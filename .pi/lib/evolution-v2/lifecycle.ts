/** Records completed-task retrieval outcomes and retires versions after count-based thresholds. */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { normalizeEvolutionFactScope, evolutionFactScopeSchema, type EvolutionFactScope } from "../evolution/fact-store.ts";
import { evolutionDigest, publishEvolutionJSON, readEvolutionJSON } from "../evolution/storage.ts";
import { readLibraryState, retireExperience, scopeDirectory } from "./store.ts";
import { experienceRetirement, hash, text, type ExperienceRetirement, type PolicyEvent } from "./types.ts";

const emptyHead = "0".repeat(64);
const skillOutcome = Type.Union([Type.Literal("unretrieved"), Type.Literal("used"), Type.Literal("unused"), Type.Literal("unknown")]);
const observationSchema = Type.Union([
	Type.Object(
		{ kind: Type.Literal("skill"), key: text, id: hash, controlVersion: text, outcome: skillOutcome },
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("memory"),
			key: text,
			id: hash,
			controlVersion: text,
			outcome: Type.Union([Type.Literal("unretrieved"), Type.Literal("retrieved")]),
		},
		{ additionalProperties: false },
	),
]);
const lifecycleEventSchema = Type.Object(
	{
		version: Type.Literal(1),
		id: hash,
		parentId: hash,
		scope: evolutionFactScopeSchema,
		taskId: hash,
		observations: Type.Array(observationSchema),
	},
	{ additionalProperties: false },
);
export type LifecycleObservation = Static<typeof observationSchema>;
export type LifecycleEvent = Static<typeof lifecycleEventSchema>;
export interface LifecycleState {
	scope: EvolutionFactScope;
	head: string;
	events: LifecycleEvent[];
}

/** Reads and verifies the scoped append-only lifecycle ledger. */
export function readLifecycleState(scope: EvolutionFactScope): LifecycleState {
	const normalized = normalizeEvolutionFactScope(scope);
	const result: LifecycleState = { scope: normalized, head: emptyHead, events: [] };
	while (existsSync(join(lifecycleDirectory(normalized), "events", `${result.head}.json`))) {
		const decoded = readEvolutionJSON(join(lifecycleDirectory(normalized), "events", `${result.head}.json`));
		if (!Check(lifecycleEventSchema, decoded)) throw new Error("Invalid V2 lifecycle event.");
		const { id, ...payload } = decoded;
		if (
			id !== evolutionDigest(payload) ||
			decoded.parentId !== result.head ||
			!isDeepStrictEqual(decoded.scope, normalized) ||
			new Set(decoded.observations.map((item) => `${item.kind}:${item.id}:${item.controlVersion}`)).size !==
				decoded.observations.length
		)
			throw new Error("V2 lifecycle event identity or scope changed.");
		result.events.push(decoded);
		result.head = decoded.id;
	}
	return result;
}

/** Records one successful task once, then appends retirement events for any threshold it reaches. */
export function recordLifecycleTask(
	scope: EvolutionFactScope,
	taskId: string,
	observations: LifecycleObservation[],
	thresholds: ExperienceRetirement = experienceRetirement,
): PolicyEvent[] {
	const normalized = normalizeEvolutionFactScope(scope);
	const current = readLibraryState(normalized);
	const eligible = observations.filter((observation) => {
		const selection = current.selections.find(
			(item) => item.kind === observation.kind && item.key === observation.key,
		);
		return (
			selection?.enabled === true &&
			selection.id === observation.id &&
			selection.controlVersion === observation.controlVersion
		);
	});
	const initial = readLifecycleState(normalized);
	if (!initial.events.some((event) => event.taskId === taskId) && eligible.length)
		appendLifecycleEvent(normalized, taskId, eligible);
	const ledger = readLifecycleState(normalized);
	const library = readLibraryState(normalized);
	const retired: PolicyEvent[] = [];
	for (const selection of library.selections.filter((item) => item.enabled)) {
		const history = ledger.events.flatMap((event) =>
			event.observations.filter(
				(observation) =>
					observation.kind === selection.kind &&
					observation.key === selection.key &&
					observation.id === selection.id &&
					observation.controlVersion === selection.controlVersion,
			),
		);
		const reason = retirementReason(selection.kind, history, thresholds);
		if (!reason) continue;
		const event = retireExperience(normalized, selection.id, selection.controlVersion, reason);
		if (event) retired.push(event);
	}
	return retired;
}

function retirementReason(
	kind: LifecycleObservation["kind"],
	history: LifecycleObservation[],
	thresholds: ExperienceRetirement,
): string | null {
	if (kind === "memory") {
		const recent = history.filter((item) => item.kind === "memory").slice(-thresholds.memoryUnretrievedTasks);
		return recent.length === thresholds.memoryUnretrievedTasks && recent.every((item) => item.outcome === "unretrieved")
			? `连续 ${thresholds.memoryUnretrievedTasks} 个合格任务未检索，自动退役。`
			: null;
	}
	const skillHistory = history.filter((item) => item.kind === "skill");
	const recentTasks = skillHistory.slice(-thresholds.skillUnretrievedTasks);
	if (
		recentTasks.length === thresholds.skillUnretrievedTasks &&
		recentTasks.every((item) => item.outcome === "unretrieved")
	)
		return `连续 ${thresholds.skillUnretrievedTasks} 个合格任务未进入技能候选目录，自动退役。`;
	const recentExposures = skillHistory
		.filter((item) => item.outcome !== "unretrieved")
		.slice(-thresholds.skillUnusedRetrievals);
	if (
		recentExposures.length === thresholds.skillUnusedRetrievals &&
		recentExposures.every((item) => item.kind === "skill" && item.outcome === "unused")
	)
		return `最近 ${thresholds.skillUnusedRetrievals} 次候选目录曝光均无可核验使用，自动退役。`;
	return null;
}

function appendLifecycleEvent(scope: EvolutionFactScope, taskId: string, observations: LifecycleObservation[]): void {
	while (true) {
		const state = readLifecycleState(scope);
		if (state.events.some((event) => event.taskId === taskId)) return;
		const payload = {
			version: 1 as const,
			parentId: state.head,
			scope: state.scope,
			taskId,
			observations,
		};
		const event: LifecycleEvent = { ...payload, id: evolutionDigest(payload) };
		if (publishEvolutionJSON(join(lifecycleDirectory(state.scope), "events", `${state.head}.json`), event)) return;
	}
}

function lifecycleDirectory(scope: EvolutionFactScope): string {
	return join(scopeDirectory(scope), "lifecycle");
}
