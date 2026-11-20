/** Defines the Qwen retrieval profile, billing boundaries, and explicit keyword/hybrid configuration. */
import { type Static, Type } from "typebox";
import { bm25SettingsSchema, defaultBm25Settings } from "./bm25.ts";

const text = Type.String({ pattern: "\\S" });
const positive = Type.Number({ exclusiveMinimum: 0 });
export const embeddingProfileSchema = Type.Object(
	{
		endpoint: text,
		model: Type.Literal("qwen3-vl-embedding"),
		dimension: Type.Union([
			Type.Literal(256),
			Type.Literal(512),
			Type.Literal(768),
			Type.Literal(1024),
			Type.Literal(1536),
			Type.Literal(2048),
			Type.Literal(2560),
		]),
		apiKeyEnv: Type.String({ pattern: "^[A-Z][A-Z0-9_]*$" }),
		chunkBytes: Type.Integer({ minimum: 4 }),
	},
	{ additionalProperties: false },
);
export const embeddingPricingSchema = Type.Object(
	{
		currency: Type.Literal("CNY"),
		inputPerMillionCny: positive,
		priceDate: text,
		priceSource: text,
		usdPerCny: Type.Union([positive, Type.Null()]),
		conversionBasis: Type.String(),
	},
	{ additionalProperties: false },
);
export const hybridSettingsSchema = Type.Object(
	{
		mode: Type.Literal("hybrid"),
		lexical: bm25SettingsSchema,
		profile: embeddingProfileSchema,
		pricing: embeddingPricingSchema,
		rankWindow: Type.Integer({ minimum: 1 }),
		rankConstant: Type.Integer({ minimum: 1 }),
		indexMaxRequests: Type.Integer({ minimum: 1 }),
		queryMaxRequests: Type.Integer({ minimum: 1 }),
		indexTimeoutMs: Type.Integer({ minimum: 1 }),
		requestTimeoutMs: Type.Integer({ minimum: 1 }),
		maxEstimatedUsd: positive,
	},
	{ additionalProperties: false },
);
export const retrievalSettingsSchema = Type.Union([
	Type.Object({ mode: Type.Literal("keyword") }, { additionalProperties: false }),
	hybridSettingsSchema,
]);
export type EmbeddingProfile = Static<typeof embeddingProfileSchema>;
export type EmbeddingPricing = Static<typeof embeddingPricingSchema>;
export type HybridSettings = Static<typeof hybridSettingsSchema>;
export type RetrievalSettings = Static<typeof retrievalSettingsSchema>;
export type EmbeddingPhase = "embedding_index" | "embedding_query";
export interface EmbeddingUsage {
	inputTokens: number;
	imageTokens: number;
	totalTokens: number;
}
export interface EmbeddingReservation {
	attemptId: string;
	phase: EmbeddingPhase;
	inputBytes: number;
	inputTokensUpperBound: number;
	profileHash: string;
	pricing: EmbeddingPricing;
	reservedUsd: number;
}
export type EmbeddingAttempt = {
	attemptId: string;
	phase: EmbeddingPhase;
	profileHash: string;
	textHash: string;
	durationMs: number;
	providerRequestId: string | null;
	reason: string | null;
	reservedUsd: number;
} & (
	| { state: "not_sent"; usage: null; estimatedCny: 0; estimatedUsd: 0 }
	| { state: "reported"; usage: EmbeddingUsage; estimatedCny: number; estimatedUsd: number }
	| { state: "unknown"; usage: null; estimatedCny: null; estimatedUsd: null }
);
export interface EmbeddingHooks {
	reserve: (reservation: EmbeddingReservation) => Promise<boolean>;
	settle: (attempt: EmbeddingAttempt) => Promise<void>;
}
export interface EmbeddingValue {
	vector: number[];
	attemptId: string;
	usage: EmbeddingUsage;
	cached: boolean;
}
export interface EmbeddingRuntime {
	profileHash: string;
	embedText: (text: string, phase: EmbeddingPhase, signal: AbortSignal) => Promise<EmbeddingValue>;
}
export interface EmbeddingFactoryOptions {
	settings: HybridSettings;
	journalRoot: string;
	runDir: string;
}
export type EmbeddingFactory = (options: EmbeddingFactoryOptions) => EmbeddingRuntime;

/** Creates a real hybrid configuration; absent conversion remains visibly unconfigured until supplied by the user. */
export function defaultHybridSettings(usdPerCny: number | null = null, conversionBasis = ""): HybridSettings {
	return {
		mode: "hybrid",
		lexical: defaultBm25Settings(),
		profile: {
			endpoint:
				"https://dashscope.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding",
			model: "qwen3-vl-embedding",
			dimension: 1024,
			apiKeyEnv: "DASHSCOPE_API_KEY",
			chunkBytes: 8000,
		},
		pricing: {
			currency: "CNY",
			inputPerMillionCny: 0.7,
			priceDate: "2026-11-17",
			priceSource: "https://help.aliyun.com/zh/model-studio/qwen3-vl-embedding",
			usdPerCny,
			conversionBasis,
		},
		rankWindow: 50,
		rankConstant: 60,
		indexMaxRequests: 64,
		queryMaxRequests: 64,
		indexTimeoutMs: 300_000,
		requestTimeoutMs: 30_000,
		maxEstimatedUsd: 0.2,
	};
}
