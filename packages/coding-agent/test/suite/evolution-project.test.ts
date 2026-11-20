/** Exercises the explicit historical V1 factory independently of the ordinary project's V2 entry point. */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { evolutionFactScopeSchema } from "../../../../.pi/lib/evolution/fact-store.ts";
import { listEvolutionLibrary } from "../../../../.pi/lib/evolution/memory-policy.ts";
import {
	initializeEvolutionProject,
	readEvolutionProject,
	resolveEvolutionProjectScope,
} from "../../../../.pi/lib/evolution/project-config.ts";
import { createEvolutionProjectExtension } from "../../../../.pi/lib/evolution/project-extension.ts";
import { evolutionRunRecordedChannel } from "../../../../.pi/lib/evolution/run-recorded-event.ts";
import { createEvolutionFactProject, latestEvolutionFact, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";
import { createTestUiContext, getMessageText, type Harness } from "./harness.ts";

describe("historical V1 project self-evolution", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
	const sessions: Harness[] = [];
	afterEach(async () => {
		for (const harness of sessions.splice(0))
			await harness.session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		while (projects.length) projects.pop()?.cleanup();
	});
	async function fixture(extra: InlineExtension[] = []) {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const configured = initializeEvolutionProject(project.root);
		const source = await project.createSource([evolutionRunTrace, createEvolutionProjectExtension(), ...extra]);
		sessions.push(source);
		const notifications: { message: string; type: string | undefined }[] = [];
		await source.session.bindExtensions({
			uiContext: createTestUiContext({ notify: (message, type) => notifications.push({ message, type }) }),
		});
		return { project, source, configured, notifications };
	}
	it("separates environments and interface changes without depending on tool ordering", async () => {
		const f = await fixture();
		const tools = [
			{ name: "one", description: "read", parameters: Type.Object({}) },
			{ name: "two", description: "read", parameters: Type.Object({ id: Type.String() }) },
		];
		const scope = resolveEvolutionProjectScope(f.configured, tools);
		expect(resolveEvolutionProjectScope(f.configured, [...tools].reverse())).toEqual(scope);
		expect(
			resolveEvolutionProjectScope(
				{ ...f.configured, config: { ...f.configured.config, environment: "production" } },
				tools,
			).serviceId,
		).not.toBe(scope.serviceId);
		expect(
			resolveEvolutionProjectScope(f.configured, [
				{ ...tools[0], parameters: Type.Object({ changed: Type.Boolean() }) },
			]).interfaceVersion,
		).not.toBe(scope.interfaceVersion);
		const nested = join(f.project.root, "nested");
		mkdirSync(nested);
		expect(readEvolutionProject(nested)?.projectRoot).toBe(f.project.root);
		const isolated = initializeEvolutionProject(nested);
		expect(isolated.projectRoot).toBe(nested);
		expect(readEvolutionProject(nested)?.projectRoot).toBe(nested);
		expect(readEvolutionProject(f.project.root)?.projectRoot).toBe(f.project.root);
	});
	it("learns a fact through the current Pi model registry and recalls it on the next task without manual SDK wiring", async () => {
		const f = await fixture();
		f.source.setResponses([
			fauxAssistantMessage([fauxToolCall("get_export_limits", {}, { id: "native-limit" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("limits read"),
			() => fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [latestEvolutionFact(f.source)] })),
		]);
		await f.source.session.prompt("Read export batch size limits.");
		await f.source.session.prompt("/evolution wait");
		expect(f.source.faux.state.callCount).toBe(3);
		const seen: string[] = [];
		f.source.setResponses([
			(context) => {
				seen.push(context.messages.map(getMessageText).join("\n"));
				return fauxAssistantMessage("done");
			},
		]);
		await f.source.session.prompt("Use the export batch size constraint.");
		await f.source.session.prompt("/evolution wait");
		expect(seen[0]).toContain('"value":200');
		expect(seen[0]).toContain("unmeasured");
		expect(
			f.source.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === "evolution-run"),
		).toHaveLength(2);
		expect(f.notifications.filter((note) => note.type === "error" || note.type === "warning")).toEqual([]);
	});
	it("learns an explicit user preference even when the main run uses no tool", async () => {
		const f = await fixture();
		f.source.setResponses([
			fauxAssistantMessage("已记下。"),
			() => {
				const user = f.source.sessionManager
					.getEntries()
					.findLast((entry) => entry.type === "message" && entry.message.role === "user");
				if (!user) throw new Error("Expected user message.");
				return fauxAssistantMessage(
					JSON.stringify({
						status: "memories",
						facts: [],
						memories: [
							{
								kind: "preference",
								key: "readme.language",
								instruction: "README 使用中文。",
								appliesTo: "README documentation",
								evidence: [{ entryId: user.id, quote: "以后 README 使用中文。" }],
							},
						],
					}),
				);
			},
		]);
		await f.source.session.prompt("以后 README 使用中文。");
		await f.source.session.prompt("/evolution wait");
		const seen: string[] = [];
		f.source.setResponses([
			(context) => {
				seen.push(context.messages.map(getMessageText).join("\n"));
				return fauxAssistantMessage("done");
			},
		]);
		await f.source.session.prompt("Write README documentation.");
		expect(seen[0]).toContain("README 使用中文");
		expect(f.source.faux.state.callCount).toBe(3);
	});
	it("turns off new learning while retaining local inspection and can be enabled again", async () => {
		const f = await fixture();
		await f.source.session.prompt("/evolution off");
		expect(readEvolutionProject(f.project.root)?.config.enabled).toBe(false);
		f.source.setResponses([fauxAssistantMessage("ordinary answer")]);
		await f.source.session.prompt("以后 README 使用中文。");
		expect(f.source.faux.state.callCount).toBe(1);
		await f.source.session.prompt("/evolution status");
		expect(f.notifications.at(-1)?.message).toContain("observations");
		await f.source.session.prompt("/evolution on");
		expect(readEvolutionProject(f.project.root)?.config.enabled).toBe(true);
	});
	it("continues the main task if the project configuration is malformed", async () => {
		const f = await fixture();
		writeFileSync(f.configured.configFile, '{"enabled":"invalid"}');
		f.source.setResponses([fauxAssistantMessage("main task completed")]);
		await f.source.session.prompt("A normal task.");
		expect(f.source.session.getLastAssistantText()).toBe("main task completed");
		expect(f.source.faux.state.callCount).toBe(1);
		expect(f.notifications.some((note) => note.type === "warning")).toBe(true);
	});
	it("provides lifecycle commands without additional model requests", async () => {
		const f = await fixture();
		f.source.setResponses([
			fauxAssistantMessage([fauxToolCall("get_export_limits", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("read"),
			() => fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [latestEvolutionFact(f.source)] })),
		]);
		await f.source.session.prompt("Read export limits.");
		await f.source.session.prompt("/evolution wait");
		await f.source.session.prompt("/evolution status");
		const record = f.source.sessionManager
			.getEntries()
			.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-fact-retrieval");
		expect(record).toBeDefined();
		if (record?.type !== "custom" || !Check(Type.Object({ scope: evolutionFactScopeSchema }), record.data))
			throw new Error("Expected the scope recorded by the actual context hook.");
		const scope = record.data.scope;
		const item = listEvolutionLibrary(scope).items[0];
		expect(item.kind).toBe("fact");
		const before = f.source.faux.state.callCount;
		await f.source.session.prompt(`/evolution disable fact ${item.record.id} Reviewed disabled candidate.`);
		await f.source.session.prompt("/evolution list");
		expect(f.notifications.at(-1)?.message).toContain('"enabled": false');
		await f.source.session.prompt(`/evolution enable fact ${item.record.id} Restore reviewed candidate.`);
		expect(f.source.faux.state.callCount).toBe(before);
	});
	it("removes the current cached references when the project is turned off during a tool loop", async () => {
		const f = await fixture();
		f.source.setResponses([
			fauxAssistantMessage([fauxToolCall("get_export_limits", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("read"),
			() => fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [latestEvolutionFact(f.source)] })),
		]);
		await f.source.session.prompt("Read export batch size.");
		await f.source.session.prompt("/evolution wait");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const later: string[] = [];
		f.source.setResponses([
			async (context) => {
				expect(context.messages.map(getMessageText).join("\n")).toContain("evolution-fact-context");
				started.resolve();
				await release.promise;
				return fauxAssistantMessage([fauxToolCall("get_export_limits", {})], { stopReason: "toolUse" });
			},
			(context) => {
				later.push(context.messages.map(getMessageText).join("\n"));
				return fauxAssistantMessage("done");
			},
		]);
		const task = f.source.session.prompt("Read export batch size again.");
		await started.promise;
		try {
			await f.source.session.prompt("/evolution off");
		} finally {
			release.resolve();
			await task;
		}
		expect(later[0]).not.toContain("evolution-fact-context");
		expect(f.source.faux.state.callCount).toBe(5);
	});
	it("does not learn another session's recorded-run notification on a shared event bus", async () => {
		let send: (data: unknown) => void = () => {
			throw new Error("Expected bridge.");
		};
		const f = await fixture([
			(pi) => {
				send = (data) => pi.events.emit(evolutionRunRecordedChannel, data);
			},
		]);
		f.source.setResponses([
			fauxAssistantMessage([fauxToolCall("get_export_limits", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("read"),
			() => fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [latestEvolutionFact(f.source)] })),
		]);
		await f.source.session.prompt("Read export limits.");
		await f.source.session.prompt("/evolution wait");
		const foreign = await f.project.createSource();
		const run = await runEvolutionFactTask(foreign, "other session's source");
		send({ source: run.source, aborted: false, toolCallCount: 1 });
		await f.source.session.prompt("/evolution wait");
		expect(f.source.faux.state.callCount).toBe(3);
	});
});
