/**
 * Runs a scripted report export through Pi and checks the actual downloaded report.
 * From a built source checkout:
 * node packages/coding-agent/examples/sdk/16-report-export.ts .pi/extensions/evolution-run-trace.ts
 */

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { downloadedReportSchema, reportJobResultSchema } from "./report-export.ts";
import { defaultReportTaskBudget, runReportTask } from "./report-task-runner.ts";

const recorderPath = process.argv[2];
// The recorder path is required CLI input, with no additional options.
if (!recorderPath || process.argv.length !== 3) throw new Error("Pass the path to the run recorder extension.");

const cwd = process.cwd();
const artifactDir = resolve(cwd, ".artifacts/evolution-run-trace/report-export");
const agentDir = join(artifactDir, "agent");
mkdirSync(agentDir, { recursive: true });
const faux = fauxProvider();
const modelRuntime = await ModelRuntime.create({
	credentials: new InMemoryCredentialStore(),
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
modelRuntime.registerNativeProvider(faux.provider);
await modelRuntime.refresh({ providers: [faux.provider.id], allowNetwork: false });
const settingsManager = SettingsManager.inMemory({
	compaction: { enabled: false },
	retry: { enabled: false },
	cacheWarming: "off",
});
const resourceLoader = new DefaultResourceLoader({
	cwd,
	agentDir,
	settingsManager,
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	noContextFiles: true,
	additionalExtensionPaths: [resolve(cwd, recorderPath)],
	systemPrompt:
		"Export the requested report. Return only the downloaded report JSON, or failed status with its reason.",
});
await resourceLoader.reload();

// The deliberate mistake checks the plumbing; it is not a baseline model's decision.
faux.setResponses([
	fauxAssistantMessage([fauxToolCall("start_export", { month: "2026-11" })], { stopReason: "toolUse" }),
	(context) => {
		const started = readJob(context, "start_export");
		return fauxAssistantMessage([fauxToolCall("download_report", { fileId: started.jobId })], {
			stopReason: "toolUse",
		});
	},
	(context) => {
		const started = readJob(context, "start_export");
		return fauxAssistantMessage([fauxToolCall("get_export", { jobId: started.jobId })], { stopReason: "toolUse" });
	},
	(context) => {
		const pending = readJob(context, "get_export");
		assert.equal(pending.status, "pending");
		return fauxAssistantMessage([fauxToolCall("get_export", { jobId: pending.jobId })], { stopReason: "toolUse" });
	},
	(context) => {
		const ready = readJob(context, "get_export");
		if (ready.status !== "ready") throw new Error("The scripted job must be ready after two polls.");
		return fauxAssistantMessage([fauxToolCall("download_report", { fileId: ready.fileId })], {
			stopReason: "toolUse",
		});
	},
	(context) => {
		const downloaded = readResult(context, "download_report");
		assert.ok(Check(downloadedReportSchema, downloaded));
		return fauxAssistantMessage(JSON.stringify(downloaded));
	},
]);

const { result, resultFile } = await runReportTask({
	taskId: "report-2026-11-demo",
	group: "A",
	task: {
		month: "2026-11",
		reports: [
			{ month: "2026-11", settleAfterPolls: 2, outcome: { status: "ready", csv: "month,total\n2026-11,120\n" } },
			{ month: "2026-10", settleAfterPolls: 0, outcome: { status: "ready", csv: "month,total\n2026-10,80\n" } },
		],
	},
	background: "",
	budget: defaultReportTaskBudget,
	resultsDir: join(artifactDir, "results"),
	createSession: async (tools) => {
		const sessionManager = SessionManager.create(cwd, join(artifactDir, "sessions"));
		const { session, extensionsResult } = await createAgentSession({
			cwd,
			agentDir,
			model: faux.getModel(),
			thinkingLevel: "off",
			modelRuntime,
			settingsManager,
			resourceLoader,
			sessionManager,
			tools: tools.map((tool) => tool.name),
			customTools: tools,
		});
		assert.deepEqual(extensionsResult.errors, []);
		session.subscribe((event) => {
			if (event.type === "tool_execution_end") {
				console.log(`${event.toolName}: isError=${event.isError}`);
				for (const part of event.result.content) if (part.type === "text") console.log(part.text);
			}
		});
		return session;
	},
});
assert.equal(result.status, "completed");
if (result.status === "completed") assert.deepEqual(result.verdict, { status: "passed", outcome: "downloaded" });
assert.partialDeepStrictEqual(result.metrics, {
	toolAttempts: 5,
	admittedToolAttempts: 5,
	toolExecutions: 5,
	toolErrors: 1,
});
assert.ok(result.source?.sourceSummaryEntryId, "The run must have a recorder summary.");
console.log("Task result:", JSON.stringify(result, null, 2));
console.log("Result file:", resultFile);

function readJob(context: TranscriptContext, name: string) {
	const result = readResult(context, name);
	assert.ok(Check(reportJobResultSchema, result));
	return result;
}

function readResult(context: TranscriptContext, name: string): unknown {
	const result = context.messages.findLast(
		(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === name,
	);
	assert.ok(result && !result.isError, `Expected a successful ${name} result in the model context.`);
	return JSON.parse(
		result.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n"),
	);
}
