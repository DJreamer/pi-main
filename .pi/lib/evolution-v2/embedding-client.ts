/** Sends one metered native Qwen request, preserves billed failures, and never retries implicitly. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { evolutionDigest, publishEvolutionJSON, readEvolutionJSON } from "../evolution/storage.ts";
import { beginEmbeddingAttempt, embeddingJobDirectory, finishEmbeddingAttempt } from "./embedding-journal.ts";
import {
	type EmbeddingAttempt,
	type EmbeddingHooks,
	type EmbeddingRuntime,
	type EmbeddingUsage,
	type EmbeddingValue,
	type HybridSettings,
	hybridSettingsSchema,
} from "./embedding-types.ts";

export interface EmbeddingClientOptions {
	settings: HybridSettings;
	journalRoot: string;
	runDir: string;
	hooks?: EmbeddingHooks;
	fetch?: typeof fetch;
	environment?: NodeJS.ProcessEnv;
}
const usageSchema = Type.Object({
	input_tokens: Type.Integer({ minimum: 0 }),
	image_tokens: Type.Integer({ minimum: 0 }),
	total_tokens: Type.Integer({ minimum: 0 }),
});
const responseUsageSchema = Type.Object({ usage: usageSchema });
const responseIdSchema = Type.Object({ request_id: Type.String({ minLength: 1 }) });
const responseVectorSchema = Type.Object({
	output: Type.Object({
		embeddings: Type.Array(
			Type.Object({
				index: Type.Literal(0),
				type: Type.Literal("vl"),
				embedding: Type.Array(Type.Number()),
			}),
			{ minItems: 1, maxItems: 1 },
		),
	}),
});
const cachedSchema = Type.Object(
	{
		profileHash: Type.String(),
		textHash: Type.String(),
		digest: Type.String(),
		attemptId: Type.String(),
		vector: Type.Array(Type.Number()),
		usage: Type.Object({
			inputTokens: Type.Integer({ minimum: 0 }),
			imageTokens: Type.Literal(0),
			totalTokens: Type.Integer({ minimum: 0 }),
		}),
	},
	{ additionalProperties: false },
);

/** Includes every vector-affecting profile property in a stable, key-order-independent identity. */
export function embeddingProfileHash(settings: HybridSettings): string {
	const p = settings.profile;
	return evolutionDigest([
		"qwen-native-v1",
		p.endpoint,
		p.model,
		p.dimension,
		p.chunkBytes,
		"unicode-utf8-v1",
		"l2-v1",
	]);
}

/** Creates a session-owned client; an unknown or rejected request poisons further sends in this operation. */
export function createEmbeddingRuntime(options: EmbeddingClientOptions): EmbeddingRuntime {
	const settings = options.settings;
	const profileHash = embeddingProfileHash(settings);
	let failed: string | null = null;
	let upperUsd = 0;
	const counts = { embedding_index: 0, embedding_query: 0 };
	return {
		profileHash,
		embedText: async (text, phase, signal) => {
			signal.throwIfAborted();
			if (failed) throw new Error(`Embedding operation stopped: ${failed}`);
			// Configuration is a disk/SDK trust boundary; only the selected native provider receives its credential.
			if (!Check(hybridSettingsSchema, settings)) throw new Error("Invalid hybrid retrieval configuration.");
			const endpoint = new URL(settings.profile.endpoint);
			if (
				endpoint.protocol !== "https:" ||
				endpoint.username ||
				endpoint.password ||
				(endpoint.port !== "" && endpoint.port !== "443") ||
				endpoint.search ||
				endpoint.hash ||
				(endpoint.hostname !== "dashscope.aliyuncs.com" &&
					!endpoint.hostname.endsWith(".cn-beijing.maas.aliyuncs.com")) ||
				endpoint.pathname !== "/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding"
			)
				throw new Error("Embedding endpoint must be the native Beijing DashScope service.");
			const textHash = evolutionDigest(text);
			const root = phase === "embedding_index" ? options.journalRoot : join(options.runDir, "embedding-jobs");
			const directory = embeddingJobDirectory(root, profileHash, phase, textHash);
			const cachedPath = join(directory, "value.json");
			if (existsSync(cachedPath)) {
				const decoded = readEvolutionJSON(cachedPath);
				if (!Check(cachedSchema, decoded)) throw new Error("Invalid cached embedding at the disk boundary.");
				const { digest, ...payload } = decoded;
				if (
					digest !== evolutionDigest(payload) ||
					decoded.profileHash !== profileHash ||
					decoded.textHash !== textHash ||
					decoded.vector.length !== settings.profile.dimension ||
					decoded.usage.totalTokens !== decoded.usage.inputTokens ||
					!decoded.vector.every(Number.isFinite) ||
					Math.abs(Math.hypot(...decoded.vector) - 1) > 1e-6
				)
					throw new Error("Cached embedding identity, dimension or usage changed.");
				return { vector: decoded.vector, usage: decoded.usage, attemptId: decoded.attemptId, cached: true };
			}
			const key = (options.environment ?? process.env)[settings.profile.apiKeyEnv];
			if (!key) throw new Error("Embedding credential is not configured in the selected environment variable.");
			const rate = settings.pricing.usdPerCny;
			if (rate === null || !settings.pricing.conversionBasis.trim())
				throw new Error("Embedding conversion is not configured.");
			const limit = phase === "embedding_index" ? settings.indexMaxRequests : settings.queryMaxRequests;
			if (counts[phase] >= limit) throw new Error("Embedding request budget reached.");
			signal.throwIfAborted();
			const inputBytes = Buffer.byteLength(text, "utf8");
			const inputTokensUpperBound = inputBytes + 2048;
			const reservedUsd = (inputTokensUpperBound * settings.pricing.inputPerMillionCny * rate) / 1_000_000;
			if (upperUsd + reservedUsd > settings.maxEstimatedUsd) throw new Error("Embedding cost budget reached.");
			const claim = beginEmbeddingAttempt(directory, profileHash, phase, textHash);
			const start = performance.now();
			const base = { attemptId: claim.attemptId, phase, profileHash, textHash, reservedUsd };
			let allowed = false;
			let sent = false;
			let usage: EmbeddingUsage | null = null;
			let providerRequestId: string | null = null;
			let reason: string | null = null;
			let vector: number[] | null = null;
			try {
				allowed =
					(await options.hooks?.reserve({
						attemptId: claim.attemptId,
						phase,
						inputBytes,
						inputTokensUpperBound,
						profileHash,
						pricing: settings.pricing,
						reservedUsd,
					})) ?? true;
				if (!allowed) throw new Error("Embedding campaign budget reservation rejected.");
				upperUsd += reservedUsd;
				const payload = {
					model: settings.profile.model,
					input: { contents: [{ text }] },
					parameters: { dimension: settings.profile.dimension, enable_fusion: false },
				};
				if (!publishEvolutionJSON(join(directory, "request.json"), { payload, phase, profileHash, textHash }))
					throw new Error("Embedding request evidence already exists.");
				const bounded = AbortSignal.any([signal, AbortSignal.timeout(settings.requestTimeoutMs)]);
				bounded.throwIfAborted();
				counts[phase]++;
				sent = true;
				const response = await (options.fetch ?? fetch)(endpoint, {
					method: "POST",
					redirect: "error",
					signal: bounded,
					headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
					body: JSON.stringify(payload),
				});
				const raw = await response.text();
				let decoded: unknown;
				try {
					decoded = JSON.parse(raw);
					if (
						Check(responseUsageSchema, decoded) &&
						decoded.usage.image_tokens === 0 &&
						decoded.usage.total_tokens === decoded.usage.input_tokens
					) {
						usage = {
							inputTokens: decoded.usage.input_tokens,
							imageTokens: 0,
							totalTokens: decoded.usage.total_tokens,
						};
					}
					if (Check(responseIdSchema, decoded))
						providerRequestId = decoded.request_id.replaceAll(key, "[REDACTED]");
				} finally {
					if (
						!publishEvolutionJSON(join(directory, "response.json"), {
							status: response.status,
							body: raw.replaceAll(key, "[REDACTED]"),
						})
					)
						throw new Error("Embedding response evidence already exists.");
				}
				if (!usage) throw new Error("Qwen usage is missing or inconsistent; retain billing reservation.");
				if (!providerRequestId) throw new Error("Qwen request_id is missing; known usage remains billed.");
				if (!response.ok) throw new Error(`Qwen provider returned HTTP ${response.status}.`);
				if (!Check(responseVectorSchema, decoded)) throw new Error("Invalid native Qwen vector response.");
				const rawVector = decoded.output.embeddings[0].embedding;
				// Wire numeric policy: TS numbers do not guarantee a finite, non-zero vector of the requested dimension.
				if (rawVector.length !== settings.profile.dimension)
					throw new Error("Qwen vector has an invalid dimension.");
				const norm = Math.hypot(...rawVector);
				if (!Number.isFinite(norm) || norm === 0) throw new Error("Qwen vector has an invalid dimension or norm.");
				signal.throwIfAborted();
				vector = rawVector.map((value) => value / norm);
			} catch (error) {
				reason = (error instanceof Error ? error.message : String(error)).replaceAll(key, "[REDACTED]");
				failed = reason;
			}
			const common = { ...base, durationMs: Math.round(performance.now() - start), providerRequestId, reason };
			const attempt: EmbeddingAttempt = usage
				? {
						...common,
						state: "reported",
						usage,
						estimatedCny: (usage.inputTokens * settings.pricing.inputPerMillionCny) / 1_000_000,
						estimatedUsd: (usage.inputTokens * settings.pricing.inputPerMillionCny * rate) / 1_000_000,
					}
				: sent
					? { ...common, state: "unknown", usage: null, estimatedCny: null, estimatedUsd: null }
					: { ...common, state: "not_sent", usage: null, estimatedCny: 0, estimatedUsd: 0 };
			finishEmbeddingAttempt(directory, attempt);
			if (allowed) {
				await options.hooks?.settle(attempt);
				if (attempt.state !== "unknown") upperUsd -= reservedUsd - attempt.estimatedUsd;
			}
			if (reason || !vector || !usage) throw new Error(reason ?? "Embedding did not produce a usable vector.");
			const value = { profileHash, textHash, attemptId: claim.attemptId, vector, usage };
			publishEvolutionJSON(cachedPath, { ...value, digest: evolutionDigest(value) });
			return { vector, attemptId: claim.attemptId, usage, cached: false } satisfies EmbeddingValue;
		},
	};
}
