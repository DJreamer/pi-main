/** Keeps immutable Qwen attempt claims and explicit retry links, independently of the frozen experience library. */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { evolutionDigest, publishEvolutionJSON, readEvolutionJSON } from "../evolution/storage.ts";
import type { EmbeddingAttempt, EmbeddingPhase } from "./embedding-types.ts";

const uuid = Type.String({ pattern: "^[a-f0-9-]{36}$" });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const claimSchema = Type.Object(
	{
		attemptId: uuid,
		profileHash: hash,
		textHash: hash,
		phase: Type.Union([Type.Literal("embedding_index"), Type.Literal("embedding_query")]),
		startedAt: Type.String(),
		retryOf: Type.Union([uuid, Type.Null()]),
		digest: hash,
	},
	{ additionalProperties: false },
);
const retrySchema = Type.Object(
	{
		parentAttemptId: uuid,
		child: uuid,
		reason: Type.String({ pattern: "\\S" }),
		ambiguous: Type.Boolean(),
		createdAt: Type.String(),
	},
	{ additionalProperties: false },
);

/** Resolves only explicit retry children; a previous claim is never silently removed or stolen. */
export function embeddingJobDirectory(
	root: string,
	profileHash: string,
	phase: EmbeddingPhase,
	textHash: string,
): string {
	let directory = join(root, evolutionDigest([profileHash, phase, textHash]));
	while (existsSync(join(directory, "retry.json"))) {
		const retry = readEvolutionJSON(join(directory, "retry.json"));
		if (!Check(retrySchema, retry)) throw new Error("Invalid embedding retry at the disk boundary.");
		const claim = readClaim(directory);
		if (claim.attemptId !== retry.parentAttemptId) throw new Error("Embedding retry parent changed.");
		directory = join(directory, "retries", retry.child);
	}
	return directory;
}

/** Claims an unattempted operation atomically, retaining all possibly sent attempts. */
export function beginEmbeddingAttempt(directory: string, profileHash: string, phase: EmbeddingPhase, textHash: string) {
	const retryOf = basename(dirname(directory)) === "retries" ? readClaim(dirname(dirname(directory))).attemptId : null;
	const payload = {
		attemptId: randomUUID(),
		profileHash,
		phase,
		textHash,
		startedAt: new Date().toISOString(),
		retryOf,
	};
	const claim = { ...payload, digest: evolutionDigest(payload) };
	if (!publishEvolutionJSON(join(directory, "claim.json"), claim))
		throw new Error("Embedding operation was already claimed; explicit retry is required.");
	return claim;
}

/** Publishes one terminal accounting record without modifying its claim or response. */
export function finishEmbeddingAttempt(directory: string, attempt: EmbeddingAttempt): void {
	if (!publishEvolutionJSON(join(directory, "outcome.json"), attempt))
		throw new Error("Embedding attempt already has a terminal outcome.");
}

/** Authorizes one new child attempt while retaining the original claim, billing and rejection. */
export function retryEmbeddingAttempt(
	directory: string,
	attemptId: string,
	reason: string,
	ambiguous: boolean,
): string {
	if (!reason.trim()) throw new Error("Embedding retry requires an explicit reason.");
	const claim = readClaim(directory);
	if (claim.attemptId !== attemptId) throw new Error("Embedding retry names another attempt.");
	if (existsSync(join(directory, "value.json")))
		throw new Error("A successful immutable embedding does not need retry.");
	if (!existsSync(join(directory, "outcome.json")) && !ambiguous)
		throw new Error("An embedding claim without an outcome needs an explicit ambiguous retry.");
	if (
		existsSync(join(directory, "outcome.json")) &&
		Check(Type.Object({ state: Type.Literal("unknown") }), readEvolutionJSON(join(directory, "outcome.json"))) &&
		!ambiguous
	)
		throw new Error("An embedding attempt with unknown billing needs an explicit ambiguous retry.");
	const child = randomUUID();
	if (
		!publishEvolutionJSON(join(directory, "retry.json"), {
			parentAttemptId: attemptId,
			child,
			reason,
			ambiguous,
			createdAt: new Date().toISOString(),
		})
	)
		throw new Error("Embedding attempt already has a retry child.");
	return join(directory, "retries", child);
}

/** Summarizes immutable local attempts for status without editing claims, sources or accounting evidence. */
export function inspectEmbeddingBilling(roots: string[]) {
	let reportedCny = 0;
	let reportedUsd = 0;
	let unknown = 0;
	const attempts = new Set<string>();
	for (const root of roots) {
		if (!existsSync(root)) continue;
		for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
			if (!entry.isFile() || entry.name !== "claim.json") continue;
			const directory = entry.parentPath;
			const claim = readClaim(directory);
			if (attempts.has(claim.attemptId)) continue;
			attempts.add(claim.attemptId);
			if (!existsSync(join(directory, "outcome.json"))) {
				unknown++;
				continue;
			}
			const outcome = readEvolutionJSON(join(directory, "outcome.json"));
			// Status reads persisted receipts, not typed same-host client results.
			if (
				!Check(
					Type.Object({
						attemptId: uuid,
						state: Type.Union([Type.Literal("reported"), Type.Literal("not_sent"), Type.Literal("unknown")]),
						estimatedCny: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
						estimatedUsd: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
					}),
					outcome,
				) ||
				outcome.attemptId !== claim.attemptId
			)
				throw new Error("Invalid embedding billing receipt at the disk boundary.");
			if (outcome.state === "unknown" || outcome.estimatedCny === null || outcome.estimatedUsd === null) unknown++;
			else {
				reportedCny += outcome.estimatedCny;
				reportedUsd += outcome.estimatedUsd;
			}
		}
	}
	return {
		status: unknown ? "unknown" : attempts.size ? "settled" : "empty",
		attempts: attempts.size,
		unknown,
		reportedCny,
		reportedUsd,
		estimatedCny: unknown ? null : reportedCny,
		estimatedUsd: unknown ? null : reportedUsd,
	};
}

function readClaim(directory: string) {
	const value = readEvolutionJSON(join(directory, "claim.json"));
	if (!Check(claimSchema, value)) throw new Error("Invalid embedding claim at the disk boundary.");
	const { digest, ...payload } = value;
	if (evolutionDigest(payload) !== digest) throw new Error("Embedding claim hash changed.");
	return value;
}
