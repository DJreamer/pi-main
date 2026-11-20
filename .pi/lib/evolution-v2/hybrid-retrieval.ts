/** Combines scoped BM25 and vector ranks, retaining explicit overlap scoring for historical keyword controls. */
import { terms } from "../evolution/fact-retriever.ts";
import { evolutionDigest } from "../evolution/storage.ts";
import { type Bm25Explanation, type Bm25Settings, experienceKeywordText, rankBm25Records } from "./bm25.ts";
import type { EmbeddingRuntime, EmbeddingValue, HybridSettings } from "./embedding-types.ts";
import type { LibrarySnapshot } from "./store.ts";
import type { Experience } from "./types.ts";
import { prepareVectorIndex, readVectorIndex, type VectorIndexSnapshot } from "./vector-index.ts";

export interface RankedExperience {
	id: string;
	keywordScore: number;
	keywordAlgorithm: "overlap" | "bm25";
	bm25: Bm25Explanation | null;
	keywordRank: number | null;
	vectorScore: number | null;
	vectorRank: number | null;
	rrfScore: number;
	finalRank: number;
	winningChunk: number | null;
}
export interface RetrievalAudit {
	mode: "hybrid";
	lexical: Bm25Settings;
	queryHash: string;
	indexId: string;
	libraryHead: string;
	profileHash: string;
	reusedQuery: boolean;
	reusedRanking: boolean;
	ranks: RankedExperience[];
}
export interface RetrievalRuntime {
	rank: (query: string, records: Experience[], signal: AbortSignal) => Promise<RankedExperience[]>;
}
export interface HybridRuntimeOptions {
	settings: HybridSettings;
	embedding: EmbeddingRuntime;
	resolveIndex: (records: Experience[], signal: AbortSignal) => Promise<VectorIndexSnapshot>;
	audit: (event: RetrievalAudit) => void;
}

/** Resolves a complete index for the reader's snapshot, permitting index writes only in learning. */
export function createLibraryRetrieval(
	options: Omit<HybridRuntimeOptions, "resolveIndex"> & {
		snapshot: () => LibrarySnapshot;
		mode: "prepare" | "frozen" | (() => "prepare" | "frozen");
	},
): RetrievalRuntime {
	return createHybridRetrieval({
		...options,
		resolveIndex: async (_records, signal) => {
			const snapshot = options.snapshot();
			const mode = typeof options.mode === "function" ? options.mode() : options.mode;
			return mode === "frozen"
				? readVectorIndex(snapshot, options.settings)
				: prepareVectorIndex({ snapshot, settings: options.settings, runtime: options.embedding, signal });
		},
	});
}

/** Preserves V2's term-overlap score and timestamp/ID tie order for the explicit keyword control. */
export function rankKeywordRecords(query: string, records: Experience[]): RankedExperience[] {
	const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
	const words = terms(query, segmenter);
	const rows = records
		.map((record) => {
			const candidates = terms(experienceKeywordText(record), segmenter);
			return { record, score: [...words].filter((word) => candidates.has(word)).length };
		})
		.sort((a, b) => b.score - a.score || stable(a.record, b.record));
	return rows.map(({ record, score }, i) => ({
		id: record.id,
		keywordScore: score,
		keywordAlgorithm: "overlap",
		bm25: null,
		keywordRank: score ? i + 1 : null,
		vectorScore: null,
		vectorRank: null,
		rrfScore: 0,
		finalRank: i + 1,
		winningChunk: null,
	}));
}

/** Computes independent BM25 statistics for each eligible memory/skill corpus, including zero-hit catalog entries. */
export function rankBm25Experiences(query: string, records: Experience[], settings: Bm25Settings): RankedExperience[] {
	return (["memory", "skill"] as const).flatMap((kind) =>
		rankBm25Records(
			query,
			records.filter((record) => record.body.kind === kind),
			settings,
		).map((hit, i) => ({
			id: hit.id,
			keywordScore: hit.score,
			keywordAlgorithm: "bm25" as const,
			bm25: hit.explanation,
			keywordRank: hit.score > 0 ? i + 1 : null,
			vectorScore: null,
			vectorRank: null,
			rrfScore: 0,
			finalRank: i + 1,
			winningChunk: null,
		})),
	);
}

/** Computes per-kind top lists before fusion; a large memory set cannot consume a skill's rank window. */
export function rankHybridRecords(
	query: string,
	records: Experience[],
	index: VectorIndexSnapshot,
	queryVector: number[],
	settings: HybridSettings,
): RankedExperience[] {
	const result: RankedExperience[] = [];
	const lexical = rankBm25Experiences(query, records, settings.lexical);
	for (const kind of ["memory", "skill"] as const) {
		const selected = records.filter((record) => record.body.kind === kind);
		const byId = new Map(selected.map((record) => [record.id, record]));
		const rows = lexical.filter((row) => byId.has(row.id));
		for (const row of rows) {
			const document = index.documents.find((doc) => doc.id === row.id);
			if (!document) throw new Error("Experience revision is absent from the selected vector index.");
			for (let i = 0; i < document.chunks.length; i++) {
				const vector = document.chunks[i].vector;
				let score = 0;
				for (let j = 0; j < queryVector.length; j++) score += queryVector[j] * vector[j];
				if (row.vectorScore === null || score > row.vectorScore) {
					row.vectorScore = score;
					row.winningChunk = i;
				}
			}
			if (row.keywordRank !== null && row.keywordRank > settings.rankWindow) row.keywordRank = null;
		}
		const vectors = [...rows].sort(
			(a, b) =>
				(b.vectorScore ?? -Infinity) - (a.vectorScore ?? -Infinity) || stable(byId.get(a.id)!, byId.get(b.id)!),
		);
		for (let i = 0; i < Math.min(settings.rankWindow, vectors.length); i++) vectors[i].vectorRank = i + 1;
		for (const row of rows)
			row.rrfScore =
				(row.keywordRank === null ? 0 : 1 / (settings.rankConstant + row.keywordRank)) +
				(row.vectorRank === null ? 0 : 1 / (settings.rankConstant + row.vectorRank));
		rows.sort((a, b) => b.rrfScore - a.rrfScore || stable(byId.get(a.id)!, byId.get(b.id)!));
		rows.forEach((row, i) => {
			row.finalRank = i + 1;
		});
		result.push(...rows);
	}
	return result;
}

/** Owns query reuse and failure state for one real run; no query cache is shared across independent runs. */
export function createHybridRetrieval(options: HybridRuntimeOptions): RetrievalRuntime {
	const queries = new Map<string, Promise<EmbeddingValue>>();
	const rankings = new Map<string, RankedExperience[]>();
	let failure: string | null = null;
	return {
		rank: async (query, records, signal) => {
			signal.throwIfAborted();
			if (failure) throw new Error(`Hybrid retrieval stopped: ${failure}`);
			if (!query.trim() || records.length === 0)
				return rankBm25Experiences(query, records, options.settings.lexical);
			try {
				const index = await options.resolveIndex(records, signal);
				const queryHash = evolutionDigest(query);
				const reusedQuery = queries.has(queryHash);
				let pending = queries.get(queryHash);
				if (!pending) {
					pending = options.embedding.embedText(query, "embedding_query", signal);
					queries.set(queryHash, pending);
				}
				const value = await pending;
				signal.throwIfAborted();
				const rankingKey = evolutionDigest([queryHash, index.id, records.map((record) => record.id)]);
				const reusedRanking = rankings.has(rankingKey);
				let ranks = rankings.get(rankingKey);
				if (!ranks) {
					ranks = rankHybridRecords(query, records, index, value.vector, options.settings);
					rankings.set(rankingKey, ranks);
				}
				options.audit({
					mode: "hybrid",
					lexical: options.settings.lexical,
					queryHash,
					indexId: index.id,
					libraryHead: index.libraryHead,
					profileHash: options.embedding.profileHash,
					reusedQuery,
					reusedRanking,
					ranks,
				});
				return ranks;
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
				throw error;
			}
		},
	};
}

function stable(a: Experience, b: Experience): number {
	return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
}
