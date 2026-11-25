/** Exercises V2's real native sources and restricted review with faux models, never real credentials or paid endpoints. */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { initializeEvolutionProject, readEvolutionProject } from "../../../../.pi/lib/evolution/project-config.ts";
import { buildEvidenceCatalog, resolveEvidence } from "../../../../.pi/lib/evolution-v2/evidence.ts";
import { initializeV2Project, readV2Project, writeV2Project } from "../../../../.pi/lib/evolution-v2/project.ts";
import { createV2ProjectExtension } from "../../../../.pi/lib/evolution-v2/project-extension.ts";
import { EvolutionV2Queue, inspectV2Queue } from "../../../../.pi/lib/evolution-v2/queue.ts";
import {
	createReaderTools,
	executeRead,
	type ReaderContext,
	readSchemas,
	renderRecall,
} from "../../../../.pi/lib/evolution-v2/recall.ts";
import { reviewExperience } from "../../../../.pi/lib/evolution-v2/review.ts";
import { createEvolutionV2Session } from "../../../../.pi/lib/evolution-v2/session.ts";
import {
	captureLibrary,
	readExperience,
	readSnapshotExperience,
	rollbackExperience,
	saveExperience,
	scopeDirectory,
	selectExperience,
} from "../../../../.pi/lib/evolution-v2/store.ts";
import type { MemoryDraft, SkillDraft } from "../../../../.pi/lib/evolution-v2/types.ts";
import { experienceRetirement, recallBudget } from "../../../../.pi/lib/evolution-v2/types.ts";
import { createEvolutionFactProject, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";
import { getMessageText, getToolResult } from "./harness.ts";

describe("Hermes-style source-bound evolution V2", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		while (projects.length) projects.pop()?.cleanup();
	});
	async function fixture(label = "以后 README 默认使用中文。读取当前 export limits。") {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const source = await project.createSource();
		const run = await runEvolutionFactTask(source, label);
		const catalog = buildEvidenceCatalog(project.scope, run.source);
		const toolRef = catalog.entries.find((item) => item.evidence.role === "tool")!.label;
		const userRef = catalog.entries.find((item) => item.evidence.role === "user")!.label;
		const options = {
			scope: project.scope,
			source: run.source,
			model: project.learner.getModel(),
			modelRuntime: project.learner.session.modelRuntime,
			toolNames: ["get_export_limits"],
		};
		const memory: MemoryDraft = {
			kind: "memory",
			key: "export.limit",
			target: "memory",
			content: "当前服务报告批量上限为 200；使用前检查最新反馈。",
			evidenceRefs: [toolRef],
		};
		const skill: SkillDraft = {
			kind: "skill",
			key: "inspect-export",
			title: "检查服务限制",
			whenToUse: "需要读取当前服务配置时。",
			procedure: "调用 get_export_limits，检查当前返回。",
			pitfalls: "不要复制其他服务的临时参数。",
			verification: "调用成功且返回限制字段。",
			toolNames: ["get_export_limits"],
			requiredMemoryKeys: [],
			references: [],
			evidenceRefs: [toolRef],
			decision: {
				classification: "new",
				candidates: [],
				reason: "空库中保存可复用流程。",
				changeSummary: "建立读取与核对步骤。",
			},
		};
		const save = (draft: MemoryDraft | SkillDraft, baseVersion: string | null = null) => {
			const { evidenceRefs, ...body } = draft;
			return saveExperience({
				scope: project.scope,
				body,
				evidence: resolveEvidence(catalog, evidenceRefs),
				baseVersion,
			});
		};
		const reader = (): ReaderContext => ({
			scope: project.scope,
			snapshot: captureLibrary(project.scope),
			toolNames: options.toolNames,
			budget: recallBudget,
			audit: () => {},
		});
		return { project, source, run, catalog, options, toolRef, userRef, memory, skill, save, reader };
	}

	it("creates a skill without requiring a separately extracted API fact", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage([fauxToolCall("evolution_skill_manage", { action: "create", draft: f.skill })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("完成。"),
		]);
		const { result } = await reviewExperience(f.options);
		expect(result.status).toBe("completed");
		expect(result.requests).toBe(2);
		const library = captureLibrary(f.project.scope);
		expect(library.items).toHaveLength(1);
		expect(library.items[0].record.body.kind).toBe("skill");
		expect(library.items[0].selection.enabled).toBe(true);
		expect(library.items[0].record.effectiveness).toBe("unmeasured");
	});

	it("binds tool arguments and decoded stdout to original native JSON rather than model-written quotes", async () => {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const source = await project.createSource([
			evolutionRunTrace,
			(pi) =>
				pi.registerTool({
					name: "read_stdout",
					label: "stdout",
					description: "Read a local JSON stdout result.",
					parameters: Type.Object({ page: Type.Integer() }),
					execute: async () => ({
						content: [{ type: "text", text: JSON.stringify({ stdout: "first\nsecond\n" }) }],
						details: {},
					}),
				}),
		]);
		const beforeRunEntryId = source.sessionManager.getLeafId();
		source.setResponses([
			fauxAssistantMessage([fauxToolCall("read_stdout", { page: 2 }, { id: "stdout-call" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await source.session.prompt("Read stdout.");
		const summary = source.sessionManager
			.getEntries()
			.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-run")!;
		const catalog = buildEvidenceCatalog(project.scope, {
			sessionId: source.sessionManager.getSessionId(),
			sessionFile: source.sessionManager.getSessionFile()!,
			beforeRunEntryId,
			sourceSummaryEntryId: summary.id,
		});
		const proof = catalog.entries.find((entry) => entry.evidence.role === "tool")!.evidence;
		expect(proof.role).toBe("tool");
		if (proof.role !== "tool") throw new Error("Expected native tool proof.");
		expect(proof.call.arguments).toEqual({ page: 2 });
		expect(proof.display).toEqual({ kind: "stdout", text: "first\nsecond\n" });
		expect(proof.quote).toContain("\\n");
		const saved = saveExperience({
			scope: project.scope,
			body: {
				kind: "memory",
				key: "stdout.observation",
				target: "memory",
				content: "工具明确返回两行 stdout。",
			},
			evidence: [proof],
			baseVersion: null,
		});
		expect(readExperience(project.scope, saved.record.id).evidence[0]).toEqual(proof);
	});

	it("lets one rejected write be corrected without discarding another successful write", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("evolution_memory_manage", {
						action: "create",
						draft: { ...f.memory, evidenceRefs: ["invented"] },
					}),
					fauxToolCall("evolution_skill_manage", { action: "create", draft: f.skill }),
				],
				{ stopReason: "toolUse" },
			),
			(context) => {
				expect(context.messages.map(getMessageText).join("\n")).toContain("Unknown evidence label");
				return fauxAssistantMessage(
					[fauxToolCall("evolution_memory_manage", { action: "create", draft: f.memory })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("已修正。"),
		]);
		const { result } = await reviewExperience(f.options);
		expect(result.operations.map((operation) => operation.ok)).toEqual([false, true, true]);
		expect(result.savedIds).toHaveLength(2);
		expect(captureLibrary(f.project.scope).items).toHaveLength(2);
	});

	it("requires explicit native user evidence for preferences, including revisions", async () => {
		const f = await fixture("读取 export limits。");
		expect(() => f.save({ ...f.memory, key: "language", target: "user", evidenceRefs: [f.toolRef] })).toThrow(
			"explicit preference",
		);
		expect(() => f.save({ ...f.memory, key: "language", target: "user", evidenceRefs: [f.userRef] })).toThrow(
			"explicit preference",
		);
	});

	it("rejects tools and unsafe reference paths not supported by the source", async () => {
		const f = await fixture();
		expect(() => f.save({ ...f.skill, toolNames: ["invented_tool"] })).toThrow("absent");
		expect(() =>
			f.save({ ...f.skill, references: [{ path: "references/../../secret.md", content: "bad" }] }),
		).toThrow("safe");
		expect(captureLibrary(f.project.scope).items).toEqual([]);
	});

	it("patches a same-class skill only after reading its exact current version", async () => {
		const f = await fixture();
		const first = f.save(f.skill);
		const updated: SkillDraft = {
			...f.skill,
			procedure: `${f.skill.procedure}\n确认响应中的字段有效。`,
			decision: {
				classification: "same",
				candidates: [{ key: f.skill.key, id: first.record.id }],
				reason: "目标、适用条件和主流程一致，补充完成检查。",
				changeSummary: "补充字段检查。",
			},
		};
		f.project.learner.setResponses([
			fauxAssistantMessage([fauxToolCall("evolution_skill_view", { id: first.record.id })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				[fauxToolCall("evolution_skill_manage", { action: "patch", baseVersion: first.record.id, draft: updated })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const { result } = await reviewExperience(f.options);
		expect(result.savedIds).toHaveLength(1);
		const revised = readExperience(f.project.scope, result.savedIds[0]);
		expect(revised.parentId).toBe(first.record.id);
		expect(captureLibrary(f.project.scope).items).toHaveLength(1);
		expect(readExperience(f.project.scope, first.record.id).body).toEqual(first.record.body);
	});

	it.each(["different", "uncertain"] as const)(
		"creates and enables an independent %s-class skill even with the same tool",
		async (classification) => {
			const f = await fixture();
			const first = f.save(f.skill);
			const other: SkillDraft = {
				...f.skill,
				key: "inspect-field-integrity",
				title: "检查字段完整性",
				whenToUse: "需要确认响应字段是否完整时。",
				procedure: "读取响应并逐项确认字段存在。",
				decision: {
					classification,
					candidates: [{ key: f.skill.key, id: first.record.id }],
					reason: "使用同一工具，但任务目标不同或无法确认流程可以合并。",
					changeSummary: "保留独立候选，不改旧流程。",
				},
			};
			f.project.learner.setResponses([
				fauxAssistantMessage([fauxToolCall("evolution_skills_list", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("evolution_skill_view", { id: first.record.id })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage([fauxToolCall("evolution_skill_manage", { action: "create", draft: other })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);
			const { result } = await reviewExperience(f.options);
			expect(result.savedIds).toHaveLength(1);
			const library = captureLibrary(f.project.scope);
			expect(library.items).toHaveLength(2);
			expect(library.items.find((item) => item.record.id === first.record.id)?.selection.enabled).toBe(true);
			expect(
				library.items.filter((item) => item.record.id !== first.record.id).every((item) => item.selection.enabled),
			).toBe(true);
			expect(readExperience(f.project.scope, first.record.id).body).toEqual(first.record.body);
		},
	);

	it("rejects patching without a fresh read and rejects a stale base instead of overwriting another writer", async () => {
		const f = await fixture();
		const first = f.save(f.memory);
		f.project.learner.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("evolution_memory_manage", {
						action: "patch",
						baseVersion: first.record.id,
						draft: { ...f.memory, content: "changed" },
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("stop"),
		]);
		const failed = await reviewExperience(f.options);
		expect(failed.result.savedIds).toEqual([]);
		expect(failed.result.operations[0].ok).toBe(false);
		f.project.learner.setResponses([
			fauxAssistantMessage([fauxToolCall("evolution_memory_view", { id: first.record.id })], {
				stopReason: "toolUse",
			}),
			() => {
				f.save({ ...f.memory, content: "另一个合法写入者已更新。" }, first.record.id);
				return fauxAssistantMessage(
					[
						fauxToolCall("evolution_memory_manage", {
							action: "patch",
							baseVersion: first.record.id,
							draft: { ...f.memory, content: "stale" },
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("stop"),
		]);
		const stale = await reviewExperience(f.options);
		expect(stale.result.savedIds).toEqual([]);
		expect(JSON.stringify(stale.result.operations)).toContain("base version changed");
		expect(captureLibrary(f.project.scope).items[0].record.body).toMatchObject({
			content: "另一个合法写入者已更新。",
		});
	});

	it("stores long memories intact and skips whole entries at context and read boundaries", async () => {
		const f = await fixture();
		const saved = f.save({ ...f.memory, content: "观察条件：".repeat(20_000) });
		expect(readExperience(f.project.scope, saved.record.id).body).toMatchObject({
			content: "观察条件：".repeat(20_000),
		});
		const recalled = await renderRecall(f.reader(), "观察");
		expect(recalled.selectedMemoryIds).toEqual([]);
		expect(recalled.memoryContent).toBe("");
		expect(recalled.skipped).toHaveLength(1);
		expect((await executeRead(f.reader(), "evolution_memory_view", { id: saved.record.id })).status).toBe("error");
	});

	it("prioritizes direct preferences before environment memories without deleting overflow", async () => {
		const f = await fixture();
		const preferred = f.save({
			...f.memory,
			key: "readme.language",
			target: "user",
			content: "README 默认中文。",
			evidenceRefs: [f.userRef],
		});
		const first = await renderRecall(f.reader(), "export");
		f.save({ ...f.memory, content: "环境观察。".repeat(180) });
		const selected = await renderRecall(
			{ ...f.reader(), budget: { ...recallBudget, memoryChars: first.memoryContent.length + 20 } },
			"export",
		);
		expect(selected.selectedMemoryIds).toEqual([preferred.record.id]);
		expect(captureLibrary(f.project.scope).items).toHaveLength(2);
	});

	it("shows a zero-keyword skill and directly resolves dependencies absent from automatic memory injection", async () => {
		const f = await fixture();
		const memory = f.save(f.memory);
		const skill = f.save({ ...f.skill, requiredMemoryKeys: [f.memory.key] });
		const reader = { ...f.reader(), budget: { ...recallBudget, memoryChars: 0 } };
		const recalled = await renderRecall(reader, "completely unrelated English wording");
		expect(recalled.selectedMemoryIds).toEqual([]);
		expect(recalled.catalogIds).toEqual([skill.record.id]);
		const loaded = await executeRead(reader, "evolution_skill_view", { id: skill.record.id });
		expect(loaded.status).toBe("ok");
		expect(JSON.stringify(loaded)).toContain(memory.record.id);
		selectExperience(f.project.scope, memory.record.id, "disable", "测试停用依赖。");
		expect((await executeRead(reader, "evolution_skill_view", { id: skill.record.id })).status).toBe("error");
	});

	it("supports safe topical references and keeps their text outside the automatic catalog", async () => {
		const f = await fixture();
		const skill = f.save({
			...f.skill,
			references: [{ path: "references/verification.md", content: "REFERENCE_BODY" }],
		});
		expect((await renderRecall(f.reader(), "inspect")).catalogContent).not.toContain("REFERENCE_BODY");
		const loaded = await executeRead(f.reader(), "evolution_skill_view", {
			id: skill.record.id,
			path: "references/verification.md",
		});
		expect(JSON.stringify(loaded)).toContain("REFERENCE_BODY");
		expect(
			(await executeRead(f.reader(), "evolution_skill_view", { id: skill.record.id, path: "../../outside" })).status,
		).toBe("error");
	});

	it("skips an oversized complete catalog entry and still exposes the remaining skills", async () => {
		const f = await fixture();
		const short = f.save(f.skill);
		const large = f.save({ ...f.skill, key: "large-catalog", title: "giant", whenToUse: "x".repeat(5000) });
		const listed = await executeRead(f.reader(), "evolution_skills_list", { query: "giant" });
		expect(listed).toMatchObject({
			status: "ok",
			data: { items: [{ id: short.record.id }], skipped: [{ id: large.record.id }], total: 2 },
		});
	});

	it("does not count a reference as reading SKILL.md and requires reading references before replacing them", async () => {
		const f = await fixture();
		const first = f.save({ ...f.skill, references: [{ path: "references/check.md", content: "original" }] });
		const updated: SkillDraft = {
			...f.skill,
			references: [{ path: "references/check.md", content: "revised" }],
			decision: {
				classification: "same",
				candidates: [{ key: f.skill.key, id: first.record.id }],
				reason: "同目标流程补充参考说明。",
				changeSummary: "更新已有参考文件。",
			},
		};
		const patch = () =>
			fauxAssistantMessage(
				[
					fauxToolCall("evolution_skill_manage", {
						action: "patch",
						baseVersion: first.record.id,
						draft: updated,
					}),
				],
				{ stopReason: "toolUse" },
			);
		f.project.learner.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("evolution_skill_view", { id: first.record.id, path: "references/check.md" })],
				{ stopReason: "toolUse" },
			),
			patch(),
			fauxAssistantMessage("stop"),
		]);
		const referenceOnly = await reviewExperience(f.options);
		expect(referenceOnly.result.savedIds).toEqual([]);
		expect(JSON.stringify(referenceOnly.result.operations)).toContain("current complete version");
		f.project.learner.setResponses([
			fauxAssistantMessage([fauxToolCall("evolution_skill_view", { id: first.record.id })], {
				stopReason: "toolUse",
			}),
			patch(),
			fauxAssistantMessage(
				[fauxToolCall("evolution_skill_view", { id: first.record.id, path: "references/check.md" })],
				{ stopReason: "toolUse" },
			),
			patch(),
			fauxAssistantMessage("done"),
		]);
		const revised = await reviewExperience(f.options);
		expect(revised.result.savedIds).toHaveLength(1);
		expect(revised.result.operations.map((operation) => operation.ok)).toEqual([true, false, true, true]);
		expect(readExperience(f.project.scope, first.record.id).body).toMatchObject({
			references: [{ path: "references/check.md", content: "original" }],
		});
	});

	it("rejects attaching a valid snapshot to another declared service scope", async () => {
		const f = await fixture();
		const saved = f.save(f.memory);
		const reader = { ...f.reader(), scope: { ...f.project.scope, serviceId: "other-service" } };
		expect(await executeRead(reader, "evolution_memory_view", { id: saved.record.id })).toMatchObject({
			status: "error",
		});
		await expect(renderRecall(reader, "limits")).rejects.toThrow("declared scope");
	});

	it("keeps revisions and source bytes intact through disable, rollback and explicit version selection", async () => {
		const f = await fixture();
		const first = f.save(f.memory);
		const snapshot = captureLibrary(f.project.scope);
		const oldBytes = libraryFiles(f.project.scope.projectRoot);
		const second = f.save({ ...f.memory, content: "新版观察。" }, first.record.id);
		expect(readSnapshotExperience(snapshot, first.record.id).id).toBe(first.record.id);
		const disabled = selectExperience(f.project.scope, second.record.id, "disable", "人工停用。");
		expect(() => readSnapshotExperience(snapshot, first.record.id)).toThrow("operator");
		rollbackExperience(f.project.scope, disabled.id, "撤销停用。");
		selectExperience(f.project.scope, first.record.id, "select", "选择原版本。");
		expect(captureLibrary(f.project.scope).items[0].record.id).toBe(first.record.id);
		for (const [path, digest] of Object.entries(oldBytes)) expect(fileDigest(path)).toBe(digest);
	});

	it("rejects changed native evidence, edited Markdown, and another environment", async () => {
		const f = await fixture();
		const saved = f.save(f.memory);
		expect(() => readExperience({ ...f.project.scope, serviceId: "another-service" }, saved.record.id)).toThrow();
		const markdown = join(scopeDirectory(f.project.scope), "revisions", saved.record.id, "memory.md");
		writeFileSync(markdown, "edited\n");
		expect(() => readExperience(f.project.scope, saved.record.id)).toThrow("Markdown");
		writeFileSync(markdown, `${f.memory.content}\n`);
		writeFileSync(
			f.run.source.sessionFile,
			readFileSync(f.run.source.sessionFile, "utf8").replace("读取当前 export limits", "篡改原生 export limits"),
		);
		expect(() => readExperience(f.project.scope, saved.record.id)).toThrow("source changed");
	});

	it("never dispatches task tools during review and stops after sixteen model requests", async () => {
		const f = await fixture();
		f.project.learner.setResponses(
			Array.from({ length: 16 }, () =>
				fauxAssistantMessage([fauxToolCall("get_export_limits", {})], { stopReason: "toolUse" }),
			),
		);
		const { result } = await reviewExperience(f.options);
		expect(result.status).toBe("request_limit");
		expect(result.requests).toBe(16);
		expect(result.operations.every((operation) => !operation.ok)).toBe(true);
		expect(result.savedIds).toEqual([]);
		expect(
			f.source.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "message" && entry.message.role === "toolResult"),
		).toHaveLength(1);
	});

	it("uses a 300-second abort signal and retains a completed prefix after cancellation", async () => {
		const f = await fixture();
		const controller = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		f.project.learner.setResponses([
			fauxAssistantMessage([fauxToolCall("evolution_memory_manage", { action: "create", draft: f.memory })], {
				stopReason: "toolUse",
			}),
			() => {
				controller.abort(new Error("simulated review deadline"));
				return fauxAssistantMessage("stop");
			},
		]);
		const { result } = await reviewExperience(f.options);
		expect(timeout).toHaveBeenCalledWith(300_000);
		expect(result.status).toBe("timeout");
		expect(result.infrastructureFailure).toBe(true);
		expect(result.savedIds).toHaveLength(1);
		expect(captureLibrary(f.project.scope).items).toHaveLength(1);
	});

	it("does not execute otherwise valid calls from a truncated model response", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage([fauxToolCall("evolution_memory_manage", { action: "create", draft: f.memory })], {
				stopReason: "length",
			}),
		]);
		const { result } = await reviewExperience(f.options);
		expect(result.status).toBe("output_limit");
		expect(result.operations).toEqual([]);
		expect(captureLibrary(f.project.scope).items).toEqual([]);
	});

	it("claims a queued source once, recovers without replay, and links an explicit retry", async () => {
		const f = await fixture();
		const errors: string[] = [];
		const queue = new EvolutionV2Queue((failure) => errors.push(failure.reason));
		f.project.learner.setResponses([fauxAssistantMessage("无新经验。"), fauxAssistantMessage("显式重试无新经验。")]);
		const id = queue.enqueue(f.options);
		queue.enqueue(f.options);
		await queue.waitForIdle();
		expect(f.project.learner.faux.state.callCount).toBe(1);
		expect(queue.recover(f.options).recovered).toEqual([]);
		const retry = queue.retry(f.project.scope, id, f.options, "用户显式重试测试。", false);
		await queue.waitForIdle();
		expect(retry).not.toBe(id);
		expect(f.project.learner.faux.state.callCount).toBe(2);
		expect(inspectV2Queue(f.project.scope).jobs).toHaveLength(2);
		expect(errors).toEqual([]);
		await queue.close();
	});

	it("uses real read tools in a frozen Pi session without writing library or review files", async () => {
		const f = await fixture();
		const saved = f.save({ ...f.skill, procedure: "ALGORITHM_BODY_TOKEN：调用 get_export_limits 并核对返回。" });
		const errors: string[] = [];
		const engine = createEvolutionV2Session({
			resolve: () => ({ scope: f.project.scope, mode: "read", recallEnabled: true }),
			onError: (failure) => errors.push(failure.reason),
		});
		const recipient = await f.project.createSource([evolutionRunTrace, engine.extension]);
		const before = libraryFiles(f.project.scope.projectRoot);
		recipient.setResponses([
			(context) => {
				const text = context.messages.map(getMessageText).join("\n");
				expect(text).toContain(saved.record.id);
				expect(text).not.toContain("ALGORITHM_BODY_TOKEN");
				return fauxAssistantMessage(
					[fauxToolCall("evolution_skill_view", { id: saved.record.id }, { id: "read-skill" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				expect(context.messages.map(getMessageText).join("\n")).toContain("ALGORITHM_BODY_TOKEN");
				return fauxAssistantMessage([fauxToolCall("get_export_limits", {})], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		await recipient.session.prompt("inspect current service");
		expect(libraryFiles(f.project.scope.projectRoot)).toEqual(before);
		expect(inspectV2Queue(f.project.scope).jobs).toEqual([]);
		const read = recipient.sessionManager
			.getEntries()
			.find((entry) => entry.type === "custom" && entry.customType === "evolution-v2-read");
		expect(read).toMatchObject({ data: { toolCallId: "read-skill", status: "ok", ids: [saved.record.id] } });
		expect(errors).toEqual([]);
	});

	it("keeps new background versions invisible to an existing session snapshot", async () => {
		const f = await fixture();
		f.save(f.memory);
		const engine = createEvolutionV2Session({
			resolve: () => ({ scope: f.project.scope, mode: "read", recallEnabled: true }),
			onError: (failure) => {
				throw new Error(failure.reason);
			},
		});
		const recipient = await f.project.createSource([evolutionRunTrace, engine.extension]);
		recipient.setResponses([fauxAssistantMessage("first")]);
		await recipient.session.prompt("inspect");
		f.save({ ...f.memory, key: "new-note", content: "NEW_SESSION_ONLY" });
		recipient.setResponses([
			(context) => {
				expect(context.messages.map(getMessageText).join("\n")).not.toContain("NEW_SESSION_ONLY");
				return fauxAssistantMessage("second");
			},
		]);
		await recipient.session.prompt("inspect again");
	});

	it("keeps the first snapshot when recall is enabled or learning is frozen inside the same session", async () => {
		const f = await fixture();
		const old = f.save(f.memory);
		let recallEnabled = false;
		let changeFlags = () => {};
		const engine = createEvolutionV2Session({
			resolve: () => ({ scope: f.project.scope, mode: "read", recallEnabled }),
			onError: (failure) => {
				throw new Error(failure.reason);
			},
		});
		const recipient = await f.project.createSource([
			evolutionRunTrace,
			engine.extension,
			(pi) => {
				changeFlags = () => pi.events.emit("evolution-v2:reset", {});
			},
		]);
		recipient.setResponses([fauxAssistantMessage("recall initially disabled")]);
		await recipient.session.prompt("inspect");
		f.save({ ...f.memory, key: "later-note", content: "NEW_AFTER_FLAGS_CHANGED" });
		recallEnabled = true;
		changeFlags();
		recipient.setResponses([
			(context) => {
				const text = context.messages.map(getMessageText).join("\n");
				expect(text).toContain(old.record.id);
				expect(text).not.toContain("NEW_AFTER_FLAGS_CHANGED");
				return fauxAssistantMessage("old snapshot only");
			},
		]);
		await recipient.session.prompt("inspect with recall enabled");
	});

	it("exposes identical readers for empty groups and cannot retrieve a known private revision", async () => {
		const f = await fixture();
		const saved = f.save(f.skill);
		const reader = { ...f.reader(), snapshot: null };
		const empty = await executeRead(reader, "evolution_skills_list", {});
		expect(JSON.stringify(empty)).toContain('"items":[]');
		expect((await executeRead(reader, "evolution_skill_view", { id: saved.record.id })).status).toBe("error");
		const definitions = createReaderTools(() => reader);
		expect(definitions.map((tool) => tool.name).sort()).toEqual(Object.keys(readSchemas).sort());
		const engine = createEvolutionV2Session({
			resolve: () => ({ scope: f.project.scope, mode: "empty", recallEnabled: false }),
			onError: (failure) => {
				throw new Error(failure.reason);
			},
		});
		const recipient = await f.project.createSource([evolutionRunTrace, engine.extension]);
		recipient.setResponses([
			fauxAssistantMessage([fauxToolCall("evolution_skill_view", { id: saved.record.id })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("没有经验，继续完成当前任务。"),
		]);
		await recipient.session.prompt("Read a nonexistent experience in this empty group.");
		expect(getToolResult(recipient, "evolution_skill_view").isError).toBe(true);
	});

	it("never starts deprecated V1 from the normal project extension and initializes enabled V2 defaults", async () => {
		const f = await fixture("hello");
		const legacy = initializeEvolutionProject(f.project.root);
		const legacyBytes = readFileSync(legacy.configFile, "utf8");
		const recipient = await f.project.createSource([
			evolutionRunTrace,
			createV2ProjectExtension(),
			(pi) =>
				pi.on("before_agent_start", () => {
					expect(pi.getActiveTools().some((name) => Object.hasOwn(readSchemas, name))).toBe(false);
				}),
		]);
		recipient.setResponses([fauxAssistantMessage("hello")]);
		await recipient.session.prompt("hello");
		expect(
			recipient.sessionManager
				.getEntries()
				.some((entry) => entry.type === "custom" && entry.customType === "evolution-fact-retrieval"),
		).toBe(false);
		expect(readFileSync(legacy.configFile, "utf8")).toBe(legacyBytes);
		expect(f.project.learner.faux.state.callCount).toBe(0);
		expect(readV2Project(f.project.root)).toBeNull();
		const project = initializeV2Project(f.project.root);
		expect(readV2Project(f.project.root)?.config).toMatchObject({
			version: 2,
			learningEnabled: true,
			recallEnabled: true,
			learningModel: { provider: "deepseek", id: "deepseek-flash" },
			recallBudget,
			retirement: experienceRetirement,
			retrieval: {
				mode: "hybrid",
				lexical: { algorithm: "bm25", analyzer: "pi-terms-v2" },
				profile: { model: "qwen3-vl-embedding", apiKeyEnv: "DASHSCOPE_API_KEY" },
			},
		});
		expect(initializeV2Project(f.project.root)).toEqual(project);
		writeV2Project(project, { ...project.config, retirement: undefined });
		expect(readV2Project(f.project.root)?.config.retirement).toBeUndefined();
		const backup = join(f.project.root, ".pi", "evolution-v2", "config-backups");
		expect(readdirSync(backup)).toHaveLength(1);
		expect(JSON.parse(readFileSync(join(backup, readdirSync(backup)[0]), "utf8"))).toMatchObject({
			bytes: legacyBytes,
		});
		expect(readEvolutionProject(f.project.root)).toBeNull();
	});
});

function fileDigest(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function libraryFiles(root: string): Record<string, string> {
	const directory = join(root, ".pi", "evolution-v2");
	return Object.fromEntries(
		readdirSync(directory, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => {
				const path = join(entry.parentPath, entry.name);
				return [path, fileDigest(path)];
			}),
	);
}
