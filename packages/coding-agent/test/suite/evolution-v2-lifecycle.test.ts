/** Exercises count-based V2 retirement and task-settlement accounting with isolated scopes. */

import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { evolutionDigest } from "../../../../.pi/lib/evolution/storage.ts";
import { buildEvidenceCatalog, resolveEvidence } from "../../../../.pi/lib/evolution-v2/evidence.ts";
import {
	type LifecycleObservation,
	readLifecycleState,
	recordLifecycleTask,
} from "../../../../.pi/lib/evolution-v2/lifecycle.ts";
import { readSchemas } from "../../../../.pi/lib/evolution-v2/recall.ts";
import { createEvolutionV2Session } from "../../../../.pi/lib/evolution-v2/session.ts";
import {
	captureLibrary,
	readSnapshotExperience,
	saveExperience,
	selectExperience,
} from "../../../../.pi/lib/evolution-v2/store.ts";
import type { ExperienceBody, ExperienceRetirement, RecallBudget } from "../../../../.pi/lib/evolution-v2/types.ts";
import { experienceRetirement, recallBudget, reviewedWorkflow } from "../../../../.pi/lib/evolution-v2/types.ts";
import { createEvolutionFactProject, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";

const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
afterEach(() => {
	while (projects.length) projects.pop()?.cleanup();
});

async function fixture() {
	const project = await createEvolutionFactProject();
	projects.push(project);
	const source = await project.createSource();
	const run = await runEvolutionFactTask(source, "读取并报告当前限制。");
	const catalog = buildEvidenceCatalog(project.scope, run.source);
	const evidence = resolveEvidence(catalog, [catalog.entries.find((item) => item.evidence.role === "tool")!.label]);
	const save = (body: ExperienceBody, baseVersion: string | null = null) =>
		saveExperience({ scope: project.scope, body, evidence, baseVersion });
	const skill = (procedure: string, baseVersion?: string): ExperienceBody => ({
		kind: "skill",
		key: "inspect-limit",
		title: "读取限制",
		whenToUse: "核对服务限额",
		procedure,
		pitfalls: "以最新结果为准",
		verification: "核对返回字段",
		toolNames: ["get_export_limits"],
		requiredMemoryKeys: [],
		references: [],
		decision: {
			classification: baseVersion ? "same" : "new",
			candidates: baseVersion ? [{ key: "inspect-limit", id: baseVersion }] : [],
			reason: "保留有来源的读取流程。",
			changeSummary: "记录读取流程。",
		},
	});
	const memory = (key: string, content: string): ExperienceBody => ({
		kind: "memory",
		key,
		target: "memory",
		content,
	});
	const saveMemory = (key: string, content: string) => save(memory(key, content));
	const learning = {
		scope: project.scope,
		model: project.learner.getModel(),
		modelRuntime: project.learner.session.modelRuntime,
		toolNames: ["get_export_limits", ...Object.keys(readSchemas)],
		workflow: reviewedWorkflow,
	};
	return { project, save, saveMemory, skill, memory, learning };
}

function taskDecision(phase: "selection" | "delivery_check", skillId?: string, quote = "200") {
	const name = phase === "selection" ? "select_skill_versions" : "check_task_delivery";
	const args: JsonObject =
		phase === "selection"
			? { ids: skillId ? [skillId] : [], reason: skillId ? "当前任务符合此技能。" : "当前任务不需要已知技能。" }
			: {
					checks: [{ requirement: "完成任务", status: "met", finding: "已交付。" }],
					matches: skillId
						? [
								{
									skillId,
									instruction: "Read the current limit.",
									entryId: "actual-call",
									field: "result",
									quote,
								},
							]
						: [],
					completedWriteIds: [],
				};
	return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
}

function taskEngine(
	f: Awaited<ReturnType<typeof fixture>>,
	mode: "learn" | "read",
	retirement: ExperienceRetirement,
	budget: RecallBudget = recallBudget,
	selectionId?: string,
	useQuote = "200",
) {
	return createEvolutionV2Session({
		resolve: () => {
			const common = {
				scope: f.project.scope,
				recallEnabled: true,
				workflow: reviewedWorkflow,
				retirement,
				budget,
			};
			return mode === "learn" ? { ...common, mode, learning: f.learning } : { ...common, mode };
		},
		taskDecision: async (phase) => taskDecision(phase, selectionId, useQuote),
		onError: () => {},
	});
}

function itemFor(project: Awaited<ReturnType<typeof createEvolutionFactProject>>, key: string) {
	const item = captureLibrary(project.scope).items.find((candidate) => candidate.selection.key === key);
	if (!item) throw new Error(`Missing V2 fixture item ${key}.`);
	return item;
}

function skillOutcome(
	project: Awaited<ReturnType<typeof createEvolutionFactProject>>,
	key: string,
	outcome: "unretrieved" | "used" | "unused" | "unknown" = "unretrieved",
): LifecycleObservation {
	const item = itemFor(project, key);
	if (item.record.body.kind !== "skill") throw new Error("Expected a skill item.");
	return {
		kind: "skill",
		key: item.selection.key,
		id: item.record.id,
		controlVersion: item.selection.controlVersion,
		outcome,
	};
}

function memoryOutcome(
	project: Awaited<ReturnType<typeof createEvolutionFactProject>>,
	key: string,
	outcome: "unretrieved" | "retrieved",
): LifecycleObservation {
	const item = itemFor(project, key);
	if (item.record.body.kind !== "memory") throw new Error("Expected a memory item.");
	return {
		kind: "memory",
		key: item.selection.key,
		id: item.record.id,
		controlVersion: item.selection.controlVersion,
		outcome,
	};
}

const taskId = (index: number) => evolutionDigest({ task: index });

describe("V2 lifecycle thresholds", () => {
	it("retires a skill after 20 qualifying misses and starts a new window after operator re-enable", async () => {
		const f = await fixture();
		const saved = f.save(f.skill("Read the current limit."));
		const pinned = captureLibrary(f.project.scope);
		for (let index = 1; index < 20; index++) {
			expect(
				recordLifecycleTask(f.project.scope, taskId(index), [skillOutcome(f.project, "inspect-limit")]),
			).toEqual([]);
		}
		expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(true);
		const retired = recordLifecycleTask(f.project.scope, taskId(20), [skillOutcome(f.project, "inspect-limit")]);
		expect(retired).toHaveLength(1);
		expect(retired[0]).toMatchObject({
			action: "auto_retire",
			reason: "连续 20 个合格任务未进入技能候选目录，自动退役。",
		});
		expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(false);
		expect(readSnapshotExperience(pinned, saved.record.id).id).toBe(saved.record.id);
		expect(captureLibrary(f.project.scope).items[0].selection.enabled).toBe(false);

		selectExperience(f.project.scope, saved.record.id, "enable", "操作员确认重新启用。");
		recordLifecycleTask(f.project.scope, taskId(21), [skillOutcome(f.project, "inspect-limit")]);
		expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(true);
	});

	it("retires skills only after 10 consecutive exposed tasks without verified use", async () => {
		const f = await fixture();
		f.save(f.skill("Read the current limit."));
		for (let index = 1; index <= 9; index++)
			recordLifecycleTask(f.project.scope, taskId(index), [skillOutcome(f.project, "inspect-limit", "unused")]);
		expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(true);
		recordLifecycleTask(f.project.scope, taskId(10), [skillOutcome(f.project, "inspect-limit", "unused")]);
		expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(false);
	});

	it("keeps a skill active when its recent exposure window contains use or unknown evidence", async () => {
		const f = await fixture();
		f.save(f.skill("Read the current limit."));
		for (let index = 1; index < 10; index++) {
			const outcome = index === 1 ? "used" : "unused";
			recordLifecycleTask(f.project.scope, taskId(index), [skillOutcome(f.project, "inspect-limit", outcome)]);
		}
		expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(true);
		recordLifecycleTask(f.project.scope, taskId(10), [skillOutcome(f.project, "inspect-limit", "unknown")]);
		expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(true);
		for (let index = 11; index <= 19; index++)
			recordLifecycleTask(f.project.scope, taskId(index), [skillOutcome(f.project, "inspect-limit", "unused")]);
		expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(true);
		recordLifecycleTask(f.project.scope, taskId(20), [skillOutcome(f.project, "inspect-limit", "unused")]);
		expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(false);
	});

	it("retires memories after 50 consecutive misses and a retrieval resets the miss window", async () => {
		const f = await fixture();
		f.save(f.memory("export.limit", "当前服务报告批量上限为 200。"));
		for (let index = 1; index <= 49; index++)
			recordLifecycleTask(f.project.scope, taskId(index), [memoryOutcome(f.project, "export.limit", "unretrieved")]);
		expect(itemFor(f.project, "export.limit").selection.enabled).toBe(true);
		recordLifecycleTask(f.project.scope, taskId(50), [memoryOutcome(f.project, "export.limit", "retrieved")]);
		for (let index = 51; index <= 99; index++)
			recordLifecycleTask(f.project.scope, taskId(index), [memoryOutcome(f.project, "export.limit", "unretrieved")]);
		expect(itemFor(f.project, "export.limit").selection.enabled).toBe(true);
		recordLifecycleTask(f.project.scope, taskId(100), [memoryOutcome(f.project, "export.limit", "unretrieved")]);
		expect(itemFor(f.project, "export.limit").selection.enabled).toBe(false);
	});

	it("deduplicates tasks and isolates observations by scope and revision", async () => {
		const first = await fixture();
		const second = await fixture();
		const old = first.save(first.skill("Read the current limit."));
		second.save(second.skill("Read the current limit."));
		const smallWindow = { ...experienceRetirement, skillUnretrievedTasks: 2 };
		const original = skillOutcome(first.project, "inspect-limit");
		recordLifecycleTask(first.project.scope, taskId(1), [original], smallWindow);
		recordLifecycleTask(
			first.project.scope,
			taskId(1),
			[skillOutcome(first.project, "inspect-limit", "used")],
			smallWindow,
		);
		expect(readLifecycleState(first.project.scope).events).toHaveLength(1);
		const revised = first.save(
			first.skill("Read the current limit and verify its fields.", old.record.id),
			old.record.id,
		);
		recordLifecycleTask(first.project.scope, taskId(2), [skillOutcome(first.project, "inspect-limit")], smallWindow);
		expect(itemFor(first.project, "inspect-limit").selection.id).toBe(revised.record.id);
		expect(itemFor(first.project, "inspect-limit").selection.enabled).toBe(true);
		recordLifecycleTask(
			second.project.scope,
			taskId(1),
			[skillOutcome(second.project, "inspect-limit")],
			smallWindow,
		);
		expect(itemFor(second.project, "inspect-limit").selection.enabled).toBe(true);
	});

	it("records lifecycle outcomes only after successful learning-mode task settlement", async () => {
		for (const stopReason of ["aborted", "error"] as const) {
			const f = await fixture();
			f.save(f.skill("Read the current limit."));
			const thresholds = { ...experienceRetirement, skillUnusedRetrievals: 1 };
			const engine = taskEngine(f, "learn", thresholds);
			const source = await f.project.createSource([evolutionRunTrace, engine.extension]);
			source.setResponses([
				(context) => {
					engine.verifyProviderRequest({ messages: context.messages });
					return fauxAssistantMessage("task did not complete", { stopReason });
				},
			]);
			await source.session.prompt("Run a task that will not complete.");
			expect(readLifecycleState(f.project.scope).events).toEqual([]);
			expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(true);
			await engine.close();
		}

		const f = await fixture();
		f.save(f.skill("Read the current limit."));
		const engine = taskEngine(f, "learn", { ...experienceRetirement, skillUnusedRetrievals: 1 });
		const source = await f.project.createSource([evolutionRunTrace, engine.extension]);
		source.setResponses([
			(context) => {
				engine.verifyProviderRequest({ messages: context.messages });
				return fauxAssistantMessage("Task completed.");
			},
		]);
		await source.session.prompt("Complete a short task.");
		expect(readLifecycleState(f.project.scope).events[0]?.observations).toMatchObject([
			{ kind: "skill", outcome: "unused" },
		]);
		expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(false);
		await engine.close();
	});

	it("does not count a completed task when an experience read fails", async () => {
		const f = await fixture();
		const memory = f.saveMemory("export.limit", "当前服务报告批量上限为 200。");
		const engine = taskEngine(
			f,
			"learn",
			{ ...experienceRetirement, memoryUnretrievedTasks: 1 },
			{ ...recallBudget, memoryItems: 0 },
		);
		const source = await f.project.createSource([evolutionRunTrace, engine.extension]);
		source.setResponses([
			(context) => {
				engine.verifyProviderRequest({ messages: context.messages });
				return fauxAssistantMessage(
					[fauxToolCall("evolution_memory_view", { id: "missing-revision" }, { id: "failed-memory-read" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				engine.verifyProviderRequest({ messages: context.messages });
				return fauxAssistantMessage("Task completed after the unavailable lookup.");
			},
		]);
		await source.session.prompt("Read the stored limit.");
		expect(readLifecycleState(f.project.scope).events).toEqual([]);
		expect(itemFor(f.project, "export.limit").selection).toMatchObject({ id: memory.record.id, enabled: true });
		await engine.close();
	});

	it.each([
		{ quote: "200", outcome: "used", enabled: true },
		{ quote: "999", outcome: "unused", enabled: false },
	] as const)(
		"requires a verified skill citation before treating selection as use ($quote)",
		async ({ quote, outcome, enabled }) => {
			const f = await fixture();
			const skill = f.save(f.skill("Read the current limit."));
			const engine = taskEngine(
				f,
				"learn",
				{ ...experienceRetirement, skillUnusedRetrievals: 1 },
				recallBudget,
				skill.record.id,
				quote,
			);
			f.project.learner.setResponses([fauxAssistantMessage("No reusable experience was identified.")]);
			const source = await f.project.createSource([evolutionRunTrace, engine.extension]);
			source.setResponses([
				(context) => {
					engine.verifyProviderRequest({ messages: context.messages });
					return fauxAssistantMessage([fauxToolCall("get_export_limits", {}, { id: "actual-call" })], {
						stopReason: "toolUse",
					});
				},
				(context) => {
					engine.verifyProviderRequest({ messages: context.messages });
					return fauxAssistantMessage("The limit is 200.");
				},
			]);
			await source.session.prompt("Read the current limit.");
			expect(readLifecycleState(f.project.scope).events[0]?.observations).toContainEqual(
				expect.objectContaining({ kind: "skill", id: skill.record.id, outcome }),
			);
			expect(itemFor(f.project, "inspect-limit").selection.enabled).toBe(enabled);
			await engine.close();
		},
	);

	it("does not record a read-only task and counts a memory only after its body reaches the next request", async () => {
		const frozen = await fixture();
		frozen.save(frozen.skill("Read the current limit."));
		const readEngine = taskEngine(frozen, "read", { ...experienceRetirement, skillUnusedRetrievals: 1 });
		const readSource = await frozen.project.createSource([evolutionRunTrace, readEngine.extension]);
		readSource.setResponses([
			(context) => {
				readEngine.verifyProviderRequest({ messages: context.messages });
				return fauxAssistantMessage("Read-only task completed.");
			},
		]);
		await readSource.session.prompt("Complete a read-only task.");
		expect(readLifecycleState(frozen.project.scope).events).toEqual([]);
		expect(itemFor(frozen.project, "inspect-limit").selection.enabled).toBe(true);
		await readEngine.close();

		const f = await fixture();
		const memory = f.saveMemory("export.limit", "当前服务报告批量上限为 200。\n下次操作前重新核对。");
		const thresholds = { ...experienceRetirement, memoryUnretrievedTasks: 1 };
		const engine = taskEngine(f, "learn", thresholds, { ...recallBudget, memoryItems: 0 });
		const source = await f.project.createSource([evolutionRunTrace, engine.extension]);
		source.setResponses([
			(context) => {
				engine.verifyProviderRequest({ messages: context.messages });
				return fauxAssistantMessage(
					[fauxToolCall("evolution_memory_view", { id: memory.record.id }, { id: "memory-view" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				engine.verifyProviderRequest({ messages: context.messages });
				return fauxAssistantMessage("The limit is 200.");
			},
		]);
		await source.session.prompt("Read the stored limit.");
		expect(readLifecycleState(f.project.scope).events[0]?.observations).toContainEqual(
			expect.objectContaining({ kind: "memory", id: memory.record.id, outcome: "retrieved" }),
		);
		expect(itemFor(f.project, "export.limit").selection.enabled).toBe(true);
		await engine.close();
	});
});
