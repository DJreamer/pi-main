/** Public entry points for the default Hermes-style V2 engine. */

export type { Bm25Explanation, Bm25Settings } from "./bm25.ts";
export { bm25SettingsSchema, bm25TermCounts, defaultBm25Settings, rankBm25Records } from "./bm25.ts";

export { createEmbeddingRuntime, embeddingProfileHash } from "./embedding-client.ts";
export type {
	EmbeddingAttempt,
	EmbeddingFactory,
	EmbeddingHooks,
	EmbeddingRuntime,
	HybridSettings,
	RetrievalSettings,
} from "./embedding-types.ts";
export { defaultHybridSettings } from "./embedding-types.ts";
export { buildEvidenceCatalog } from "./evidence.ts";
export {
	createHybridRetrieval,
	createLibraryRetrieval,
	rankHybridRecords,
	rankKeywordRecords,
} from "./hybrid-retrieval.ts";
export { initializeV2Project, readV2Project, resolveV2Scope, writeV2Project } from "./project.ts";
export { createV2ProjectExtension } from "./project-extension.ts";
export { EvolutionV2Queue, inspectV2Queue } from "./queue.ts";
export { createReaderTools, executeRead, readSchemas, renderRecall } from "./recall.ts";
export { managementSchemas, reviewExperience } from "./review.ts";
export { createEvolutionV2Session } from "./session.ts";
export { readLifecycleState, recordLifecycleTask } from "./lifecycle.ts";
export {
	captureLibrary,
	experienceFiles,
	readExperience,
	readLibraryState,
	rollbackExperience,
	saveExperience,
	scopeDirectory,
	selectExperience,
} from "./store.ts";
export type { Experience, ExperienceBody, ExperienceDraft, MemoryDraft, SkillDraft } from "./types.ts";
export { hermesReference, recallBudget, reviewBudget } from "./types.ts";
export { chunkIndexText, prepareVectorIndex, readVectorIndex, retrievalSettingsHash } from "./vector-index.ts";
