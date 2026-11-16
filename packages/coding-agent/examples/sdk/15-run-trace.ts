/**
 * Runs a scripted model, persists a recorder extension's summary, and reopens it.
 * Run from a built source checkout:
 * node packages/coding-agent/examples/sdk/15-run-trace.ts .pi/extensions/evolution-run-trace.ts
 * Add --recover to correct a scripted call after receiving a missing-argument error.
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
} from "@earendil-works/pi-ai";
import {
	type CustomEntry,
	createAgentSession,
	DefaultResourceLoader,
	defineTool,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildRunReflectionInput } from "./run-reflection-input.ts";
import { parseRunReflectionOutput } from "./run-reflection-output.ts";
import { readReflectionCandidate, saveReflectionCandidate } from "./run-reflection-store.ts";

const recorderPath = process.argv[2];
const recoveryOption = process.argv[3];
// The recorder path and optional recovery flag are CLI input.
if (!recorderPath) throw new Error("Pass the path to an evolution-run recorder extension as the first argument.");
if (process.argv.length > 4 || (recoveryOption !== undefined && recoveryOption !== "--recover")) {
	throw new Error("The only supported option after the recorder path is --recover.");
}
const recover = recoveryOption === "--recover";

const cwd = process.cwd();
const artifactDir = resolve(cwd, ".artifacts/evolution-run-trace");
const agentDir = join(artifactDir, "agent");
const sessionDir = join(artifactDir, "sessions");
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
let toolExecutions = 0;
let toolResultEvents = 0;
let recoveryFeedback = "";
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
	extensionFactories: [
		(pi) => {
			pi.on("tool_result", (event) => {
				toolResultEvents++;
				console.log(`tool_result: ${event.toolCallId} ${event.toolName}`);
			});
		},
	],
	systemPrompt: "Complete the local echo demonstration, then report its result.",
});
await resourceLoader.reload();

const sessionManager = SessionManager.create(cwd, sessionDir);
const { session, extensionsResult } = await createAgentSession({
	cwd,
	agentDir,
	model: faux.getModel(),
	thinkingLevel: "off",
	modelRuntime,
	settingsManager,
	resourceLoader,
	sessionManager,
	tools: ["echo"],
	customTools: [
		defineTool({
			name: "echo",
			label: "Echo",
			description: "Return the supplied text",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_id, params) => {
				toolExecutions++;
				return { content: [{ type: "text", text: params.text }], details: {} };
			},
		}),
	],
});

faux.setResponses([
	...(recover
		? [fauxAssistantMessage([fauxToolCall("echo", {}, { id: "demo-missing-text" })], { stopReason: "toolUse" })]
		: []),
	(context) => {
		if (recover) {
			const feedback = context.messages.findLast(
				(message): message is ToolResultMessage =>
					message.role === "toolResult" && message.toolCallId === "demo-missing-text",
			);
			const text = feedback?.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			// The scripted correction depends on the error reaching the next model request.
			if (!feedback?.isError || !text?.includes('Validation failed for tool "echo"') || !text.includes("text")) {
				return fauxAssistantMessage("Recovery stopped: the expected missing-text error was not received.");
			}
			recoveryFeedback = text;
			console.log("Model received validation error:", text);
		}
		return fauxAssistantMessage([fauxToolCall("echo", { text: "trace-demo" }, { id: "demo-echo" })], {
			stopReason: "toolUse",
		});
	},
	fauxAssistantMessage("Echo completed: trace-demo"),
]);

let beforeRunEntryId: string | null = null;
try {
	assert.deepEqual(extensionsResult.errors, [], "The recorder extension must load successfully.");
	await session.bindExtensions({});
	session.subscribe((event) => {
		if (event.type === "tool_execution_start") {
			console.log(`${event.type}: ${event.toolCallId} ${event.toolName}`);
		} else if (event.type === "tool_execution_end") {
			console.log(`${event.type}: ${event.toolCallId} ${event.toolName} isError=${event.isError}`);
		} else if (event.type === "agent_settled") {
			console.log(`agent_settled: aborted=${event.aborted}`);
		}
	});
	beforeRunEntryId = sessionManager.getLeafId();
	await session.prompt("Call echo with trace-demo, then report the result.");
	console.log("Assistant:", session.getLastAssistantText());
} finally {
	session.dispose();
}

assert.equal(toolExecutions, 1, "Only the valid call must execute the tool function.");
assert.equal(toolResultEvents, 1, "Only the executed call must reach tool_result handlers.");
if (recover) assert.match(recoveryFeedback, /Validation failed for tool "echo"/);

const recorded = sessionManager
	.getEntries()
	.filter((entry): entry is CustomEntry => entry.type === "custom" && entry.customType === "evolution-run");
assert.equal(recorded.length, 1, "The run must produce exactly one summary.");
assert.partialDeepStrictEqual(recorded[0].data, {
	toolCallCount: recover ? 2 : 1,
	toolErrorCount: recover ? 1 : 0,
	aborted: false,
});

const sessionFile = sessionManager.getSessionFile();
assert.ok(sessionFile, "A persistent session must have a file path.");
const reopened = SessionManager.open(sessionFile);
const restored = reopened
	.getEntries()
	.filter((entry): entry is CustomEntry => entry.type === "custom" && entry.customType === "evolution-run");
assert.equal(restored.length, 1, "The summary must survive reopening the session file.");
assert.deepEqual(restored[0].data, recorded[0].data, "The stored summary must match the original summary.");
const reflectionInput = buildRunReflectionInput(reopened, beforeRunEntryId, restored[0].id);
assert.equal(reflectionInput.taskMessages.length, 1, "Reflection input must include the current task.");
assert.equal(reflectionInput.steps.length, recover ? 2 : 1, "Each call must have one reflection step.");
assert.ok(
	reflectionInput.steps.every((step) => step.result !== null),
	"Each demo call must have its recorded result.",
);
// A predefined proposal exercises the output boundary before a real reflection model is connected.
const scriptedReflectionJson = JSON.stringify(
	recover
		? {
				status: "candidate",
				applicability: { toolName: "echo", condition: "The current tool declaration requires text." },
				action: "Determine text from the current task and provide it explicitly when calling echo.",
				evidence: { failedCallId: "demo-missing-text", correctedCallId: "demo-echo" },
			}
		: { status: "none", reason: "This run has no failed call followed by a correction." },
);
const reflectionOutput = parseRunReflectionOutput(scriptedReflectionJson, reflectionInput);
assert.equal(reflectionOutput.status, recover ? "candidate" : "none");
assert.equal(reflectionOutput.sourceSummaryEntryId, restored[0].id);

console.log("Session file:", sessionFile);
console.log("Actual tool executions:", toolExecutions);
console.log("tool_result events:", toolResultEvents);
console.log("Reopened run summary:");
console.log(JSON.stringify(restored[0].data, null, 2));
console.log("Reflection input:");
console.log(JSON.stringify(reflectionInput, null, 2));
console.log("Checked scripted reflection output:");
console.log(JSON.stringify(reflectionOutput, null, 2));

const savedCandidate = saveReflectionCandidate(join(artifactDir, "candidates"), reflectionOutput, {
	sessionId: reopened.getSessionId(),
	sessionFile,
	beforeRunEntryId,
});
if (savedCandidate.status === "skipped") {
	console.log("Candidate storage: skipped (none)");
} else {
	const restoredCandidate = readReflectionCandidate(savedCandidate.filePath);
	assert.deepEqual(restoredCandidate, savedCandidate.record, "The candidate must survive reading from disk.");
	console.log("Candidate storage:", savedCandidate.status);
	console.log("Candidate file:", savedCandidate.filePath);
	console.log("Restored candidate:");
	console.log(JSON.stringify(restoredCandidate, null, 2));
}
