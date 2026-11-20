/** Reproduces the SDK allowlist failure and checks identical V2 reader registration using native harness/faux runs. */
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { buildEvidenceCatalog, resolveEvidence } from "../../../../.pi/lib/evolution-v2/evidence.ts";
import { readSchemas } from "../../../../.pi/lib/evolution-v2/recall.ts";
import { createEvolutionV2Session } from "../../../../.pi/lib/evolution-v2/session.ts";
import { saveExperience } from "../../../../.pi/lib/evolution-v2/store.ts";
import { assertBridgeToolNames, bridgeToolNames } from "../../../../scripts/claw-eval/protocol.ts";
import { createEvolutionFactProject, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

const task = {
	name: "get_export_limits",
	description: "Read the service's current limits.",
	input_schema: { type: "object" as const },
};
const allowed = () => bridgeToolNames({ engine: "hermes-v2", tools: [task] });

describe("V2 evaluation SDK tool allowlist", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
	const recipients: Harness[] = [];
	afterEach(async () => {
		for (const recipient of recipients.splice(0)) {
			await recipient.session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
			recipient.cleanup();
		}
		while (projects.length) projects.pop()?.cleanup();
	});
	async function fixture(mode: "A" | "B" | "C", toolAllowlist: string[]) {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const source = await project.createSource();
		const run = await runEvolutionFactTask(source, "Observe the service limits.");
		const catalog = buildEvidenceCatalog(project.scope, run.source);
		const label = catalog.entries.find((entry) => entry.evidence.role === "tool")!.label;
		const skill = saveExperience({
			scope: project.scope,
			baseVersion: null,
			evidence: resolveEvidence(catalog, [label]),
			body: {
				kind: "skill",
				key: "inspect-service-limits",
				title: "检查服务限制",
				whenToUse: "需要核对当前服务限制时。",
				procedure: "FULL_SKILL_BODY：调用 get_export_limits，核对当前返回。",
				pitfalls: "以当前工具返回为准。",
				verification: "响应包含限制字段。",
				toolNames: [task.name],
				requiredMemoryKeys: [],
				references: [],
				decision: {
					classification: "new",
					candidates: [],
					reason: "保存实际读取流程。",
					changeSummary: "建立候选。",
				},
			},
		});
		const failures: string[] = [];
		const engine = createEvolutionV2Session({
			resolve: () => ({ scope: project.scope, mode: mode === "C" ? "read" : "empty", recallEnabled: mode === "C" }),
			onError: (failure) => failures.push(failure.reason),
		});
		const recipient = await createHarness({
			cwd: project.root,
			sessionManager: SessionManager.create(project.root, join(project.root, "bridge-sessions")),
			initialActiveToolNames: [task.name],
			allowedToolNames: toolAllowlist,
			settings: { retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" },
			extensionFactories: [
				evolutionRunTrace,
				engine.extension,
				(pi) =>
					pi.registerTool({
						name: task.name,
						label: "Limits",
						description: task.description,
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: '{"maxBatchSize":200}' }], details: {} }),
					}),
			],
		});
		recipients.push(recipient);
		recipient.session.setActiveToolsByName(toolAllowlist);
		expect(recipient.session.getActiveToolNames().sort()).toEqual([...toolAllowlist].sort());
		return { recipient, skill, failures };
	}

	it("reproduces task-only filtering despite a visible skill catalog", async () => {
		const f = await fixture("C", [task.name]);
		f.recipient.setResponses([
			(context) => {
				expect(getCurrentTools(context.messages).map((tool) => tool.name)).toEqual([task.name]);
				expect(context.messages.map(getMessageText).join("\n")).toContain(f.skill.record.id);
				return fauxAssistantMessage("Catalog alone does not make its reader callable.");
			},
		]);
		await f.recipient.session.prompt("Inspect service limits.");
		expect(f.failures).toEqual([]);
	});

	it.each(["A", "B"] as const)("declares all four empty readers for group %s", async (mode) => {
		const f = await fixture(mode, allowed());
		f.recipient.setResponses([
			(context) => {
				expect(
					getCurrentTools(context.messages)
						.map((tool) => tool.name)
						.sort(),
				).toEqual(allowed().sort());
				return fauxAssistantMessage([fauxToolCall("evolution_skills_list", {})], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("No stored experience in this group."),
		]);
		await f.recipient.session.prompt("Inspect service limits.");
		const result = getToolResult(f.recipient, "evolution_skills_list");
		expect(result.isError).toBe(false);
		expect(result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n")).toContain('"items":[]');
		expect(f.failures).toEqual([]);
	});

	it("lets frozen C read full skill text and delivers it to the next faux request", async () => {
		const f = await fixture("C", allowed());
		f.recipient.setResponses([
			(context) => {
				expect(
					getCurrentTools(context.messages)
						.map((tool) => tool.name)
						.sort(),
				).toEqual(allowed().sort());
				const text = context.messages.map(getMessageText).join("\n");
				expect(text).toContain(f.skill.record.id);
				expect(text).not.toContain("FULL_SKILL_BODY");
				return fauxAssistantMessage([fauxToolCall("evolution_skill_view", { id: f.skill.record.id })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				expect(context.messages.map(getMessageText).join("\n")).toContain("FULL_SKILL_BODY");
				return fauxAssistantMessage([fauxToolCall(task.name, {})], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Done."),
		]);
		await f.recipient.session.prompt("Inspect service limits.");
		expect(getToolResult(f.recipient, "evolution_skill_view").isError).toBe(false);
		expect(getToolResult(f.recipient, task.name).isError).toBe(false);
		expect(f.failures).toEqual([]);
	});

	it("rejects missing, extra and duplicate wire tools and preserves the V1 allowlist", () => {
		const names = allowed();
		const payload = (items: string[]) => ({ tools: items.map((name) => ({ type: "function", function: { name } })) });
		expect(() => assertBridgeToolNames(payload(names), names)).not.toThrow();
		for (const items of [[task.name], [...names, "bash"], [...names, Object.keys(readSchemas)[0]]])
			expect(() => assertBridgeToolNames(payload(items), names)).toThrow("preregistered allowlist");
		expect(bridgeToolNames({ tools: [task] })).toEqual([task.name]);
		expect(() => assertBridgeToolNames({}, [])).not.toThrow();
	});
});
