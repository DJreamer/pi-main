/** Exercises independent review and the reviewed task lifecycle using native harness sessions and faux providers. */
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { buildEvidenceCatalog, resolveEvidence } from "../../../../.pi/lib/evolution-v2/evidence.ts";
import { type ReaderContext, renderRecall } from "../../../../.pi/lib/evolution-v2/recall.ts";
import { reviewExperience } from "../../../../.pi/lib/evolution-v2/review.ts";
import { createEvolutionV2Session } from "../../../../.pi/lib/evolution-v2/session.ts";
import { captureLibrary, saveExperience } from "../../../../.pi/lib/evolution-v2/store.ts";
import { containsDelivery, TaskWorkflow } from "../../../../.pi/lib/evolution-v2/task-workflow.ts";
import { recallBudget, reviewedWorkflow, type SkillDraft } from "../../../../.pi/lib/evolution-v2/types.ts";
import { createEvolutionFactProject, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";
import { getMessageText } from "./harness.ts";

const tool = "get_export_limits";
const decision = (name: string, args: JsonObject) =>
	fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const owned: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
afterEach(() => {
	while (owned.length) owned.pop()!.cleanup();
});

async function fixture() {
	const p = await createEvolutionFactProject();
	owned.push(p);
	const source = await p.createSource([evolutionRunTrace], () => 100);
	const run = await runEvolutionFactTask(source, "读取并报告当前限制。");
	const catalog = buildEvidenceCatalog(p.scope, run.source);
	const label = catalog.entries.find(({ evidence }) => evidence.role === "tool")!.label;
	const draft: SkillDraft = {
		kind: "skill",
		key: "inspect-limit",
		title: "读取限制",
		whenToUse: "核对服务限额",
		procedure: "读取当前限额",
		pitfalls: "以最新结果为准",
		verification: "核对返回字段",
		steps: [
			{
				condition: "需要限额",
				action: "读取当前限额",
				check: "核对返回字段",
				support: "observed",
				evidenceRefs: [label],
			},
		],
		toolNames: [tool],
		requiredMemoryKeys: [],
		references: [],
		evidenceRefs: [label],
		decision: {
			classification: "new",
			candidates: [],
			reason: "新库",
			changeSummary: "添加读取方法",
		},
	};
	const options = {
		scope: p.scope,
		source: run.source,
		workflow: reviewedWorkflow,
		model: p.learner.getModel(),
		modelRuntime: p.learner.session.modelRuntime,
		toolNames: [tool],
	};
	const seed = () => {
		const { steps: _steps, evidenceRefs: _refs, ...body } = draft;
		return saveExperience({
			scope: p.scope,
			body,
			evidence: resolveEvidence(catalog, [label]),
			baseVersion: null,
		}).record;
	};
	return { p, options, draft, label, seed };
}

describe("independent Flash review", () => {
	it.each(["approve", "revise"] as const)(
		"publishes only a separately approved revision (%s)",
		async (lastVerdict) => {
			const f = await fixture();
			const proposal = (draft: SkillDraft) => decision("evolution_skill_manage", { action: "create", draft });
			const critique = (verdict: string) =>
				decision("review_evidence", {
					verdict,
					reason: "核对原始 100 和草案。",
					evidenceRefs: [f.label],
				});
			f.p.learner.setResponses([
				proposal({ ...f.draft, procedure: "用固定公式得出 76。" }),
				(context) => {
					expect(captureLibrary(f.p.scope).items).toHaveLength(0);
					expect(context.messages.filter((m) => m.role === "assistant" || m.role === "toolResult")).toHaveLength(
						0,
					);
					const input = context.messages.map(getMessageText).join("\n");
					expect(input).toContain("76");
					expect(input).toContain("100");
					return critique("revise");
				},
				proposal(f.draft),
				critique(lastVerdict),
				...(lastVerdict === "revise" ? [proposal(f.draft)] : []),
				fauxAssistantMessage("结束"),
			]);
			const { result } = await reviewExperience(f.options);
			expect(result.infrastructureFailure).toBe(false);
			expect(result.critiques.map((c) => c.attempt)).toEqual([1, 2]);
			expect(result.savedIds).toHaveLength(lastVerdict === "approve" ? 1 : 0);
			expect(captureLibrary(f.p.scope).items.map(({ record }) => record.id)).toEqual(result.savedIds);
			if (lastVerdict === "approve") expect(result.critiques[1].publishedRevision).toBe(result.savedIds[0]);
			else expect(result.operations.at(-1)?.ok).toBe(false);
		},
	);
	it("rejects a step pointing outside its cited native evidence before calling the critic", async () => {
		const f = await fixture();
		f.p.learner.setResponses([
			decision("evolution_skill_manage", {
				action: "create",
				draft: {
					...f.draft,
					steps: [{ ...f.draft.steps![0], evidenceRefs: ["E999"] }],
				},
			}),
			fauxAssistantMessage("结束"),
		]);
		const { result } = await reviewExperience(f.options);
		expect(result.savedIds).toEqual([]);
		expect(result.critiques).toEqual([]);
		expect(result.operations[0].ok).toBe(false);
	});
});

describe("explicit skill selection and current-task delivery", () => {
	it("checks delivery for an empty control library using the same two decisions", async () => {
		const f = await fixture();
		const errors: string[] = [];
		const session = createEvolutionV2Session({
			resolve: () => ({ scope: f.p.scope, mode: "empty", workflow: reviewedWorkflow, recallEnabled: false }),
			onError: ({ reason }) => errors.push(reason),
		});
		const recipient = await f.p.createSource([evolutionRunTrace, session.extension]);
		recipient.setResponses([
			decision("select_skill_versions", { ids: [], reason: "空目录" }),
			(context) => {
				session.verifyProviderRequest({ messages: context.messages });
				return fauxAssistantMessage("已回答。");
			},
			decision("check_task_delivery", {
				checks: [{ requirement: "答复", status: "met", finding: "本轮已有答复" }],
				matches: [],
				completedWriteIds: [],
			}),
		]);
		await recipient.session.prompt("请答复。");
		const events = recipient.sessionManager.getEntries().filter((entry) => entry.type === "custom");
		expect(events.find((e) => e.customType === "evolution-v2-task-selection")?.data).toMatchObject({
			ids: [],
			loaded: [],
		});
		expect(events.find((e) => e.customType === "evolution-v2-task-outcome")?.data).toMatchObject({
			delivered: true,
			checked: true,
		});
		expect(errors).toEqual([]);
	});
	it.each(["select", "skip", "oversize"] as const)(
		"asks even with one candidate and verifies complete receipt (%s)",
		async (mode) => {
			const f = await fixture();
			const record = f.seed();
			const reader: ReaderContext = {
				scope: f.p.scope,
				snapshot: captureLibrary(f.p.scope),
				budget: { ...recallBudget, readChars: mode === "oversize" ? 5 : 24000 },
				toolNames: [tool],
				audit: () => {},
			};
			const catalog = await renderRecall(reader, "核对限额");
			f.p.learner.setResponses([
				decision("select_skill_versions", {
					ids: mode === "skip" ? [] : [record.id],
					reason: "按目标选择。",
				}),
			]);
			const w = new TaskWorkflow(
				"核对限额",
				null,
				(_phase, ctx) => f.options.modelRuntime.completeSimple(f.options.model, ctx),
				() => {},
			);
			const loaded = await w.select(catalog, reader);
			expect([...loaded]).toEqual(mode === "select" ? [record.id] : []);
			expect(w.allowsCall(tool, {})).toBe(false);
			if (mode === "select") {
				expect(containsDelivery({ tools: [{ description: w.frame }] }, w.frame)).toBe(false);
				expect(() => w.verifyPayload({ messages: [{ content: record.id }] })).toThrow("absent");
				expect(w.frame).toContain("核对返回字段");
			}
			w.verifyPayload({
				messages: [
					{ role: "assistant", content: null },
					{ role: "user", content: [{ type: "text", text: w.frame }] },
				],
			});
			expect(w.allowsCall(tool, {})).toBe(true);
		},
	);
	it("does not read a model-invented ID in an empty library", async () => {
		const f = await fixture();
		const reader = {
			scope: f.p.scope,
			snapshot: null,
			budget: recallBudget,
			toolNames: [tool],
			audit: () => {},
		};
		const w = new TaskWorkflow(
			"test",
			null,
			async () =>
				decision("select_skill_versions", {
					ids: ["1".repeat(64)],
					reason: "错误",
				}),
			() => {},
		);
		await expect(w.select(await renderRecall(reader, ""), reader)).rejects.toThrow("outside");
		expect(w.allowsCall(tool, {})).toBe(false);
	});
	it("delivers a frozen version, checks only this run and makes one correction before settlement", async () => {
		const f = await fixture();
		const record = f.seed();
		const failures: string[] = [];
		const engine = createEvolutionV2Session({
			resolve: () => ({
				scope: f.p.scope,
				mode: "read",
				workflow: reviewedWorkflow,
				recallEnabled: true,
			}),
			onError: (e) => failures.push(e.reason),
		});
		const recipient = await f.p.createSource([evolutionRunTrace, engine.extension]);
		recipient.setResponses([
			decision("select_skill_versions", {
				ids: [record.id],
				reason: "需要当前限制",
			}),
			(context) => {
				// Faux has no HTTP transport. Its actual received messages stand in for serialized wire input here.
				engine.verifyProviderRequest({ messages: context.messages });
				expect(context.messages.map(getMessageText).join("\n")).toContain("核对返回字段");
				return fauxAssistantMessage([fauxToolCall(tool, {}, { id: "actual-call" })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("查到了。"),
			(context) => {
				const input = context.messages.map(getMessageText).join("\n");
				expect(input).toContain("actual-call");
				expect(input).toContain("200");
				return decision("check_task_delivery", {
					checks: [{ requirement: "报告限制", status: "gap", finding: "尚未写出数值" }],
					matches: [
						{
							skillId: record.id,
							instruction: "核对返回字段",
							entryId: "actual-call",
							field: "result",
							quote: "200",
						},
					],
					completedWriteIds: [],
				});
			},
			fauxAssistantMessage("当前限制是 200。"),
		]);
		await recipient.session.prompt("报告当前限制。");
		expect(failures).toEqual([]);
		const events = recipient.sessionManager.getEntries().filter((e) => e.type === "custom");
		expect(events.filter((e) => e.customType === "evolution-v2-task-check")).toHaveLength(1);
		expect(events.find((e) => e.customType === "evolution-v2-task-outcome")?.data).toMatchObject({
			matches: [{ verifiedQuote: true }],
			answer: { text: "当前限制是 200。" },
		});
		expect(captureLibrary(f.p.scope).items.map((item) => item.record.id)).toEqual([record.id]);
	});
	it("audits a delivery response with an extra match field and retries once", async () => {
		const f = await fixture();
		const record = f.seed();
		const errors: string[] = [];
		const engine = createEvolutionV2Session({
			resolve: () => ({ scope: f.p.scope, mode: "read", workflow: reviewedWorkflow, recallEnabled: true }),
			onError: ({ reason }) => errors.push(reason),
		});
		const recipient = await f.p.createSource([evolutionRunTrace, engine.extension]);
		recipient.setResponses([
			decision("select_skill_versions", { ids: [record.id], reason: "匹配当前任务" }),
			(context) => {
				engine.verifyProviderRequest({ messages: context.messages });
				return fauxAssistantMessage("已答复。");
			},
			decision("check_task_delivery", {
				checks: [{ requirement: "答复", status: "met", finding: "已答复" }],
				matches: [
					{
						skillId: record.id,
						instruction: "核对返回字段",
						entryId: "answer-entry",
						field: "answer",
						quote: "已答复。",
						note: "",
					},
				],
				completedWriteIds: [],
			}),
			(context) => {
				const input = context.messages.map(getMessageText).join("\n");
				expect(input).toContain("上一次结构化输出无效");
				expect(input).toContain("不要添加额外字段");
				expect(input).toContain("match 对象仅使用");
				return decision("check_task_delivery", {
					checks: [{ requirement: "答复", status: "met", finding: "已答复" }],
					matches: [],
					completedWriteIds: [],
				});
			},
		]);

		await recipient.session.prompt("报告当前限制。");

		const events = recipient.sessionManager.getEntries().filter((entry) => entry.type === "custom");
		const invalid = events.find((entry) => entry.customType === "evolution-v2-task-check-invalid-response");
		expect(JSON.stringify(invalid?.data)).toContain('"note":""');
		expect(events.filter((entry) => entry.customType === "evolution-v2-task-check-response")).toHaveLength(2);
		expect(
			JSON.stringify(events.filter((entry) => entry.customType === "evolution-v2-task-check-response")[1]?.data),
		).toContain('"additionalProperties":false');
		expect(events.find((entry) => entry.customType === "evolution-v2-task-check")?.data).toMatchObject({
			matches: [],
		});
		expect(errors).toEqual([]);
	});
	it("drops a fabricated match when no skill was loaded", async () => {
		const f = await fixture();
		const errors: string[] = [];
		const engine = createEvolutionV2Session({
			resolve: () => ({ scope: f.p.scope, mode: "empty", workflow: reviewedWorkflow, recallEnabled: false }),
			onError: ({ reason }) => errors.push(reason),
		});
		const recipient = await f.p.createSource([evolutionRunTrace, engine.extension]);
		recipient.setResponses([
			decision("select_skill_versions", { ids: [], reason: "没有适用技能" }),
			(context) => {
				engine.verifyProviderRequest({ messages: context.messages });
				return fauxAssistantMessage("已答复。");
			},
			(context) => {
				const input = context.messages.map(getMessageText).join("\n");
				expect(input).toContain("skills 为空时 matches 必须为空");
				return decision("check_task_delivery", {
					checks: [{ requirement: "答复", status: "met", finding: "已答复" }],
					matches: [
						{
							skillId: "0".repeat(64),
							instruction: "请读取并报告当前限制。",
							entryId: "user-entry",
							field: "answer",
							quote: "请读取并报告当前限制。",
						},
					],
					completedWriteIds: [],
				});
			},
		]);

		await recipient.session.prompt("请读取并报告当前限制。");

		const events = recipient.sessionManager.getEntries().filter((entry) => entry.type === "custom");
		expect(events.find((entry) => entry.customType === "evolution-v2-task-check")?.data).toMatchObject({
			matches: [],
		});
		expect(events.find((entry) => entry.customType === "evolution-v2-task-outcome")?.data).toMatchObject({
			matches: [],
		});
		expect(errors).toEqual([]);
	});
	it("keeps infrastructure failure when the single delivery retry is invalid", async () => {
		const f = await fixture();
		const errors: string[] = [];
		const engine = createEvolutionV2Session({
			resolve: () => ({ scope: f.p.scope, mode: "empty", workflow: reviewedWorkflow, recallEnabled: false }),
			onError: ({ reason }) => errors.push(reason),
		});
		const recipient = await f.p.createSource([evolutionRunTrace, engine.extension]);
		const invalid = decision("check_task_delivery", {
			checks: [{ requirement: "答复", status: "met", finding: "已答复" }],
			matches: [
				{
					skillId: "0".repeat(64),
					instruction: "请读取并报告当前限制。",
					entryId: "user-entry",
					field: "answer",
					quote: "请读取并报告当前限制。",
					note: "",
				},
			],
			completedWriteIds: [],
		});
		recipient.setResponses([
			decision("select_skill_versions", { ids: [], reason: "没有适用技能" }),
			(context) => {
				engine.verifyProviderRequest({ messages: context.messages });
				return fauxAssistantMessage("已答复。");
			},
			invalid,
			invalid,
		]);

		await recipient.session.prompt("请读取并报告当前限制。");

		const events = recipient.sessionManager.getEntries().filter((entry) => entry.type === "custom");
		expect(errors).toEqual(["Agent decision: incomplete or invalid check_task_delivery (toolUse)."]);
		expect(events.filter((entry) => entry.customType === "evolution-v2-task-check-response")).toHaveLength(2);
		expect(events.filter((entry) => entry.customType === "evolution-v2-task-check-invalid-response")).toHaveLength(2);
		expect(events.some((entry) => entry.customType === "evolution-v2-task-check")).toBe(false);
	});
});
