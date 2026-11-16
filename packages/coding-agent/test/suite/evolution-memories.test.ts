/** Verifies the unified learning batch, native user provenance, skill dependencies, and reversible memory decisions. */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { manageEvolution } from "../../../../.pi/lib/evolution/admin.ts";
import { createEvolutionFactContext } from "../../../../.pi/lib/evolution/fact-context.ts";
import { extractEvolutionFacts } from "../../../../.pi/lib/evolution/fact-extractor.ts";
import { EvolutionFactQueue } from "../../../../.pi/lib/evolution/fact-queue.ts";
import { retrieveEvolutionFacts } from "../../../../.pi/lib/evolution/fact-retriever.ts";
import { listEvolutionFacts, saveEvolutionFact } from "../../../../.pi/lib/evolution/fact-store.ts";
import {
	isEvolutionObservationEnabled,
	listEvolutionLibrary,
	rollbackEvolutionPolicy,
	selectEvolutionObservation,
	setEvolutionObservationEnabled,
} from "../../../../.pi/lib/evolution/memory-policy.ts";
import { retrieveEvolutionMemories } from "../../../../.pi/lib/evolution/memory-retriever.ts";
import {
	type EvolutionMemory,
	listEvolutionMemoryIds,
	readEvolutionMemory,
	saveEvolutionMemory,
} from "../../../../.pi/lib/evolution/memory-store.ts";
import { createEvolutionFactProject, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";
import { getMessageText } from "./harness.ts";

describe("evolution skills and preferences", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
	afterEach(() => {
		while (projects.length) projects.pop()?.cleanup();
	});
	async function fixture() {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const source = await project.createSource();
		const label = "以后 README 使用中文。读取 export batch size limits。";
		const run = await runEvolutionFactTask(source, label);
		const user = source.sessionManager
			.getEntries()
			.findLast((entry) => entry.type === "message" && entry.message.role === "user");
		if (!user) throw new Error("Expected a native user entry.");
		const skill: EvolutionMemory = {
			kind: "skill",
			key: "export.inspect-limits",
			title: "Inspect export limits",
			whenToUse: "export batch size limits",
			steps: ["调用 get_export_limits 读取当前限制。", "依据当前事实设置导出参数，避免复制历史临时参数。"],
			checks: ["工具成功且返回当前服务限制。"],
			avoidWhen: ["服务环境或接口不同。"],
			toolNames: ["get_export_limits"],
			factKeys: [run.fact.key],
			evidence: run.fact.evidence,
		};
		const preference: EvolutionMemory = {
			kind: "preference",
			key: "readme.language",
			instruction: "README 使用中文。",
			appliesTo: "README documentation",
			evidence: [{ entryId: user.id, quote: "以后 README 使用中文。" }],
		};
		return {
			project,
			source,
			run,
			skill,
			preference,
			options: {
				scope: project.scope,
				source: run.source,
				modelRuntime: project.learner.session.modelRuntime,
				model: project.learner.getModel(),
			},
			recall: {
				scope: project.scope,
				query: "README export batch size",
				toolNames: ["get_export_limits"],
				availableFactKeys: [run.fact.key],
			},
		};
	}
	it("extracts all three memory kinds in one request and preserves source-linked candidates", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage(
				JSON.stringify({ status: "memories", facts: [f.run.fact], memories: [f.skill, f.preference] }),
			),
		]);
		const { result } = await extractEvolutionFacts(f.options);
		expect(result.status).toBe("saved");
		expect(result.savedFacts).toHaveLength(1);
		expect(result.savedMemories).toHaveLength(2);
		expect(f.project.learner.faux.state.callCount).toBe(1);
		expect(
			listEvolutionLibrary(f.project.scope)
				.items.map((item) => item.kind)
				.sort(),
		).toEqual(["fact", "preference", "skill"]);
		for (const saved of result.savedMemories)
			expect(readEvolutionMemory(f.project.scope, saved.record.id)).toMatchObject({
				status: "candidate",
				effectiveness: "unmeasured",
				source: f.run.source,
			});
	});
	it("rejects a forged preference before writing even an otherwise valid fact", async () => {
		const f = await fixture();
		const forged = {
			...f.preference,
			evidence: [{ entryId: f.run.fact.evidence[0].entryId, quote: "以后 README 使用中文。" }],
		};
		f.project.learner.setResponses([
			fauxAssistantMessage(JSON.stringify({ status: "memories", facts: [f.run.fact], memories: [forged] })),
		]);
		const { result } = await extractEvolutionFacts(f.options);
		expect(result.status).toBe("rejected");
		expect(listEvolutionFacts(f.project.scope)).toEqual([]);
		expect(listEvolutionMemoryIds(f.project.scope)).toEqual([]);
	});
	it("rejects preferences without a literal explicit user marker", async () => {
		const f = await fixture();
		expect(() =>
			saveEvolutionMemory(
				f.project.scope,
				{ ...f.preference, evidence: [{ ...f.preference.evidence[0], quote: "README 使用中文。" }] },
				f.run.source,
			),
		).toThrow("explicit user preference");
	});
	it("rejects skills that introduce unobserved tools", async () => {
		const f = await fixture();
		expect(() =>
			saveEvolutionMemory(f.project.scope, { ...f.skill, toolNames: ["unseen_tool"] }, f.run.source),
		).toThrow("tools absent");
	});
	it("reuses immutable memory observations and rejects changed content from the same source", async () => {
		const f = await fixture();
		const saved = saveEvolutionMemory(f.project.scope, f.preference, f.run.source);
		const bytes = readFileSync(saved.filePath, "utf8");
		expect(saveEvolutionMemory(f.project.scope, f.preference, f.run.source).status).toBe("existing");
		expect(() =>
			saveEvolutionMemory(f.project.scope, { ...f.preference, instruction: "README 使用英文。" }, f.run.source),
		).toThrow("Different content");
		expect(readFileSync(saved.filePath, "utf8")).toBe(bytes);
	});
	it("does not read a preference from another environment or changed source", async () => {
		const f = await fixture();
		const saved = saveEvolutionMemory(f.project.scope, f.preference, f.run.source);
		expect(() => readEvolutionMemory({ ...f.project.scope, serviceId: "other" }, saved.record.id)).toThrow();
		writeFileSync(
			f.run.source.sessionFile,
			readFileSync(f.run.source.sessionFile, "utf8").replace("以后 README 使用中文。", "以后 README 使用英文。"),
		);
		expect(() => readEvolutionMemory(f.project.scope, saved.record.id)).toThrow("source changed");
	});
	it("requires current fact dependencies and available tools before recalling a skill", async () => {
		const f = await fixture();
		saveEvolutionMemory(f.project.scope, f.skill, f.run.source);
		expect(retrieveEvolutionMemories(f.recall).selected).toHaveLength(1);
		expect(retrieveEvolutionMemories({ ...f.recall, availableFactKeys: [] }).selected).toEqual([]);
		expect(retrieveEvolutionMemories({ ...f.recall, toolNames: [] }).selected).toEqual([]);
	});
	it("recalls explicit preferences without requiring tools or API requests", async () => {
		const f = await fixture();
		saveEvolutionMemory(f.project.scope, f.preference, f.run.source);
		const recalled = retrieveEvolutionMemories({ ...f.recall, toolNames: [] });
		expect(recalled.selected).toHaveLength(1);
		expect(recalled.content).toContain("README 使用中文");
		expect(recalled.content).toContain("unmeasured");
		expect(f.project.learner.faux.state.callCount).toBe(0);
	});
	it("supports disabling, enabling, and rolling back an observation without editing it", async () => {
		const f = await fixture();
		const saved = saveEvolutionMemory(f.project.scope, f.preference, f.run.source);
		const bytes = readFileSync(saved.filePath, "utf8");
		const event = setEvolutionObservationEnabled(
			f.project.scope,
			"preference",
			saved.record.id,
			false,
			"Operator disabled this preference.",
		);
		expect(retrieveEvolutionMemories(f.recall).selected).toEqual([]);
		rollbackEvolutionPolicy(f.project.scope, event.id, "Restore the previous state.");
		expect(retrieveEvolutionMemories(f.recall).selected).toHaveLength(1);
		expect(() => rollbackEvolutionPolicy(f.project.scope, event.id, "Cannot undo an old head.")).toThrow(
			"current policy",
		);
		const item = listEvolutionLibrary(f.project.scope).items[0];
		expect(isEvolutionObservationEnabled(f.project.scope, item)).toBe(true);
		expect(readFileSync(saved.filePath, "utf8")).toBe(bytes);
	});
	it("keeps conflicting preferences separate until an operator chooses an existing observation", async () => {
		const f = await fixture();
		const first = saveEvolutionMemory(f.project.scope, f.preference, f.run.source);
		const next = await runEvolutionFactTask(f.source, "以后 README 使用英文。读取 export limits。");
		const user = f.source.sessionManager
			.getEntries()
			.findLast((entry) => entry.type === "message" && entry.message.role === "user");
		if (!user) throw new Error("Expected a user entry.");
		const second = saveEvolutionMemory(
			f.project.scope,
			{
				...f.preference,
				instruction: "README 使用英文。",
				evidence: [{ entryId: user.id, quote: "以后 README 使用英文。" }],
			},
			next.source,
		);
		expect(retrieveEvolutionMemories(f.recall).selected).toEqual([]);
		const event = selectEvolutionObservation(
			f.project.scope,
			"preference",
			"readme.language",
			second.record.id,
			"Review the direct user change.",
		);
		expect(retrieveEvolutionMemories(f.recall).selected[0].record.id).toBe(second.record.id);
		rollbackEvolutionPolicy(f.project.scope, event.id, "Return to unresolved preferences.");
		expect(retrieveEvolutionMemories(f.recall).selected).toEqual([]);
		expect(readEvolutionMemory(f.project.scope, first.record.id)).toBeDefined();
	});
	it("honors operator fact selection and expires it when the evidence set changes", async () => {
		const f = await fixture();
		const first = saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const next = await runEvolutionFactTask(f.source, "second source");
		const other = saveEvolutionFact(f.project.scope, { ...next.fact, value: 100 }, next.source);
		const query = { scope: f.project.scope, query: "export batch size", toolNames: ["get_export_limits"] };
		selectEvolutionObservation(
			f.project.scope,
			"fact",
			f.run.fact.key,
			other.record.id,
			"Operator chooses this candidate, not a quality upgrade.",
		);
		expect(retrieveEvolutionFacts(query).selected[0].record.id).toBe(other.record.id);
		const added = await runEvolutionFactTask(f.source, "third source");
		saveEvolutionFact(f.project.scope, added.fact, added.source);
		expect(retrieveEvolutionFacts(query).selected).toEqual([]);
		setEvolutionObservationEnabled(
			f.project.scope,
			"fact",
			other.record.id,
			false,
			"Remove the conflicting candidate from recall.",
		);
		expect(retrieveEvolutionFacts(query).selected[0].record.fact.value).toBe(200);
		expect(readFileSync(first.filePath, "utf8")).toContain('"candidate"');
	});
	it("injects fact, skill, and preference snapshots without persisting their bodies as conversation messages", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		saveEvolutionMemory(f.project.scope, f.skill, f.run.source);
		saveEvolutionMemory(f.project.scope, f.preference, f.run.source);
		const recipient = await f.project.createSource([
			createEvolutionFactContext({
				scope: f.project.scope,
				onError: (failure) => {
					throw new Error(failure.reason);
				},
			}),
		]);
		const requests: string[] = [];
		recipient.setResponses([
			(context) => {
				requests.push(context.messages.map(getMessageText).join("\n"));
				return fauxAssistantMessage("done");
			},
		]);
		await recipient.session.prompt("README export batch size");
		expect(requests[0]).toContain("evolution-fact-context");
		expect(requests[0]).toContain("evolution-memory-context");
		expect(requests[0]).toContain("Inspect export limits");
		expect(requests[0]).toContain("README 使用中文");
		expect(recipient.session.messages.filter((message) => message.role === "custom")).toEqual([]);
	});

	it("exports the complete skill conditions, dependencies, and evidence without installing it", async () => {
		const f = await fixture();
		const saved = saveEvolutionMemory(f.project.scope, f.skill, f.run.source);
		const queue = new EvolutionFactQueue(() => {});
		try {
			await manageEvolution({
				scope: f.project.scope,
				queue,
				modelOptions: f.options,
				args: `export ${saved.record.id}`,
			});
			const content = readFileSync(
				join(f.project.root, ".pi", "evolution", "exports", saved.record.id, "SKILL.md"),
				"utf8",
			);
			expect(content).toContain("不适用条件");
			expect(content).toContain("服务环境或接口不同");
			expect(content).toContain("get_export_limits");
			expect(content).toContain(f.run.fact.key);
			expect(content).toContain(f.run.fact.evidence[0].entryId);
			expect(content).toContain("效果未评测");
		} finally {
			await queue.close();
		}
	});
});
