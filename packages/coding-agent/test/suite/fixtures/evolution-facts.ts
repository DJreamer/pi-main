/** Creates isolated native tool runs and a separate faux model for background fact-learning tests. */

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type InlineExtension, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import evolutionRunTrace from "../../../../../.pi/extensions/evolution-run-trace.ts";
import type {
	EvolutionFact,
	EvolutionFactScope,
	EvolutionFactSource,
} from "../../../../../.pi/lib/evolution/fact-store.ts";
import { createHarness, type Harness } from "../harness.ts";

/** Owns a temporary project, its source sessions, and one independent extraction provider. */
export async function createEvolutionFactProject() {
	const root = mkdtempSync(join(tmpdir(), "pi-fact-learning-"));
	const learner = await createHarness({ tools: [] });
	const harnesses = [learner];
	const scope: EvolutionFactScope = {
		projectRoot: root,
		providerId: "local-tools",
		serviceId: "report-service",
		interfaceVersion: "v1",
	};
	return {
		root,
		scope,
		learner,
		async createSource(extensions: InlineExtension[] = [evolutionRunTrace], getLimit: () => number = () => 200) {
			const harness = await createHarness({
				cwd: root,
				tools: [],
				sessionManager: SessionManager.create(root, join(root, "sessions")),
				settings: { retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" },
				extensionFactories: [
					...extensions,
					(pi) =>
						pi.registerTool({
							name: "get_export_limits",
							label: "Export limits",
							description: "Read the service's current limits.",
							parameters: Type.Object({}),
							execute: async () => ({
								content: [{ type: "text", text: JSON.stringify({ maxBatchSize: getLimit() }) }],
								details: {},
							}),
						}),
				],
			});
			harnesses.push(harness);
			return harness;
		},
		cleanup() {
			while (harnesses.length > 0) harnesses.pop()?.cleanup();
			const target = resolve(root);
			if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("pi-fact-learning-")) {
				throw new Error("Refusing to remove an unexpected test project.");
			}
			rmSync(target, { recursive: true, force: true });
		},
	};
}

/** Runs a real tool with the faux source model and returns host-owned run boundaries. */
export async function runEvolutionFactTask(
	harness: Harness,
	label: string,
	toolCallId: string = randomUUID(),
): Promise<{ source: EvolutionFactSource; fact: EvolutionFact }> {
	const beforeRunEntryId = harness.sessionManager.getLeafId();
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("get_export_limits", {}, { id: toolCallId })], { stopReason: "toolUse" }),
		fauxAssistantMessage(`Completed ${label}.`),
	]);
	await harness.session.prompt(label);
	const summary = harness.sessionManager
		.getEntries()
		.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-run");
	const sessionFile = harness.sessionManager.getSessionFile();
	if (!summary || !sessionFile) throw new Error("Expected a persisted source summary.");
	return {
		source: {
			sessionId: harness.sessionManager.getSessionId(),
			sessionFile,
			beforeRunEntryId,
			sourceSummaryEntryId: summary.id,
		},
		fact: latestEvolutionFact(harness),
	};
}

/** Constructs scripted model output using the actual latest native tool result's identity. */
export function latestEvolutionFact(harness: Harness): EvolutionFact {
	const result = harness.sessionManager
		.getEntries()
		.findLast((entry) => entry.type === "message" && entry.message.role === "toolResult");
	if (result?.type !== "message" || result.message.role !== "toolResult")
		throw new Error("Expected a native tool result.");
	const decoded: unknown = JSON.parse(
		result.message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n"),
	);
	// Tool-result boundary: the fixture's fact value follows the actual service response, including changed limits.
	if (!Check(Type.Object({ maxBatchSize: Type.Integer({ minimum: 1 }) }), decoded))
		throw new Error("Expected the local service's batch limit.");
	const value = decoded.maxBatchSize;
	return {
		key: "start_export.batchSize.maximum",
		value,
		statement: `当前服务的批量上限为 ${value}。`,
		beforeAction: `为当前服务创建导出前设置 batchSize=${value}。`,
		evidence: [
			{
				entryId: result.id,
				toolCallId: result.message.toolCallId,
				toolName: result.message.toolName,
				quote: `"maxBatchSize":${value}`,
			},
		],
	};
}
