/** Public entry points for scoped self-evolution and its local control plane. */

export { manageEvolution } from "./admin.ts";
export type { EvolutionFactReobserver } from "./fact-correction.ts";
export { readEvolutionFactCorrection, reobserveEvolutionFactConflict } from "./fact-correction.ts";
export { extractEvolutionFacts } from "./fact-extractor.ts";
export { consolidateEvolutionFactKey } from "./fact-knowledge.ts";
export { createEvolutionFactLearning, isEvolutionLearningRunEligible } from "./fact-learning.ts";
export { EvolutionFactQueue, inspectEvolutionQueue, readEvolutionFactJob } from "./fact-queue.ts";
export { retrieveEvolutionFacts } from "./fact-retriever.ts";
export type { EvolutionFactScope, EvolutionFactSource } from "./fact-store.ts";
export { listEvolutionFacts, readEvolutionFact, saveEvolutionFact } from "./fact-store.ts";
export {
	listEvolutionLibrary,
	rollbackEvolutionPolicy,
	selectEvolutionObservation,
	setEvolutionObservationEnabled,
} from "./memory-policy.ts";
export { retrieveEvolutionMemories } from "./memory-retriever.ts";
export type { EvolutionMemory, StoredEvolutionMemory } from "./memory-store.ts";
export { listEvolutionMemoryIds, readEvolutionMemory, saveEvolutionMemory } from "./memory-store.ts";
export { initializeEvolutionProject, readEvolutionProject, resolveEvolutionProjectScope } from "./project-config.ts";
export { createEvolutionProjectExtension } from "./project-extension.ts";
