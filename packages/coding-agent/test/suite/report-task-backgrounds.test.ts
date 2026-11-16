/** Checks shared-source background assembly against persisted faux-model learning runs. */

import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	fauxAssistantMessage,
	fauxToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { createReportExportEnvironment, reportJobResultSchema } from "../../examples/sdk/report-export.ts";
import {
	buildReportTaskBackgrounds,
	type ReportRunReflection,
	type ReportTaskBackgrounds,
	readReportLearningRun,
	readReportTaskBackgrounds,
} from "../../examples/sdk/report-task-backgrounds.ts";
import { defaultReportTaskBudget, runReportTask } from "../../examples/sdk/report-task-runner.ts";
import { parseRunReflectionOutput } from "../../examples/sdk/run-reflection-output.ts";
import { readReflectionCandidate, saveReflectionCandidate } from "../../examples/sdk/run-reflection-store.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("report task backgrounds", () => {
	const roots: string[] = [];
	const harnesses: Harness[] = [];
	const csv = "month,total\n2026-11,120\n";

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		for (const root of roots.splice(0)) {
			const target = resolve(root);
			// Recursive cleanup only removes roots created by this suite.
			if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("pi-report-backgrounds-")) {
				throw new Error("Refusing to remove an unexpected test directory.");
			}
			rmSync(target, { recursive: true, force: true });
		}
	});

	async function recordLearning(priorTask?: string) {
		const root = mkdtempSync(join(tmpdir(), "pi-report-backgrounds-"));
		roots.push(root);
		const environment = createReportExportEnvironment({
			month: "2026-11",
			reports: [{ month: "2026-11", settleAfterPolls: 1, outcome: { status: "ready", csv } }],
		});
		const sessionManager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({
			tools: [],
			sessionManager,
			settings: { retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" },
			extensionFactories: [
				evolutionRunTrace,
				(pi) => {
					for (const tool of environment.tools) pi.registerTool(tool);
				},
			],
		});
		harnesses.push(harness);
		if (priorTask) {
			harness.setResponses([fauxAssistantMessage("OLDER_REPLY_SENTINEL")]);
			await harness.session.prompt(priorTask);
		}
		const beforeRunEntryId = sessionManager.getLeafId();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("start_export", { month: "2026-11" }, { id: "start" })], {
				stopReason: "toolUse",
			}),
			(context) => {
				const started = readJob(context, "start_export");
				return fauxAssistantMessage(
					[fauxToolCall("download_report", { fileId: started.jobId }, { id: "failed-download" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				const started = readJob(context, "start_export");
				return fauxAssistantMessage([fauxToolCall("get_export", { jobId: started.jobId }, { id: "query" })], {
					stopReason: "toolUse",
				});
			},
			(context) => {
				const ready = readJob(context, "get_export");
				if (ready.status !== "ready") throw new Error("Expected the export to be ready.");
				return fauxAssistantMessage(
					[fauxToolCall("download_report", { fileId: ready.fileId }, { id: "corrected-download" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => fauxAssistantMessage(JSON.stringify(readResult(context, "download_report"))),
		]);
		await harness.session.prompt("Download the 2026-11 report and return the downloaded JSON.");
		const finalResponse = harness.session.getLastAssistantText();
		const summary = sessionManager
			.getBranch()
			.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-run");
		const sessionFile = sessionManager.getSessionFile();
		if (!finalResponse || !summary || !sessionFile) throw new Error("Expected a persisted completed run.");
		const verdict = environment.grade(finalResponse);
		expect(verdict).toEqual({ status: "passed", outcome: "downloaded" });
		// Only fields consumed by the learning loader are needed in this persisted fixture.
		const record = {
			version: 1,
			id: randomUUID(),
			taskId: "learning-report",
			status: "completed",
			verdict,
			source: {
				sessionId: sessionManager.getSessionId(),
				sessionFile,
				beforeRunEntryId,
				sourceSummaryEntryId: summary.id,
			},
			finalResponse,
		};
		const resultFile = join(root, "learning-result.json");
		writeFileSync(resultFile, JSON.stringify(record));
		const learning = readReportLearningRun(resultFile);
		const output = parseRunReflectionOutput(
			JSON.stringify({
				status: "candidate",
				applicability: { toolName: "download_report", condition: "An export is pending or ready." },
				action: "Query the current job if pending, then download with the fileId from its ready result.",
				evidence: { failedCallId: "failed-download", correctedCallId: "corrected-download" },
			}),
			learning.input,
		);
		if (output.status !== "candidate") throw new Error("Expected a candidate.");
		return { root, harness, record, resultFile, learning, reflection: { source: learning.source, output } };
	}

	function readJob(context: TranscriptContext, name: string) {
		const result = readResult(context, name);
		if (!Check(reportJobResultSchema, result)) throw new Error("Expected a job result.");
		return result;
	}

	function readResult(context: TranscriptContext, name: string): unknown {
		const result = context.messages.findLast(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === name,
		);
		if (!result || result.isError) throw new Error(`Expected a successful ${name} result.`);
		return JSON.parse(
			result.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n"),
		);
	}

	function writeBackgrounds(root: string, bundle: ReportTaskBackgrounds): string {
		const file = join(root, "backgrounds.json");
		writeFileSync(file, JSON.stringify(bundle));
		return file;
	}

	it("reads a saved bundle, rechecks its evidence, and leaves all source files unchanged", async () => {
		const fixture = await recordLearning();
		const bundle = buildReportTaskBackgrounds(fixture.learning, fixture.reflection);
		const file = writeBackgrounds(fixture.root, bundle);
		const paths = [file, fixture.resultFile, fixture.record.source.sessionFile];
		const originals = paths.map((path) => readFileSync(path, "utf8"));
		expect(readReportTaskBackgrounds(file)).toEqual(bundle);
		expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(originals);
		writeFileSync(
			file,
			JSON.stringify({
				...bundle,
				reflection: {
					...bundle.reflection,
					evidence: { failedCallId: "invented", correctedCallId: "corrected-download" },
				},
			}),
		);
		expect(() => readReportTaskBackgrounds(file)).toThrow(
			"Evidence must identify exactly one failed call and one corrected call in this run.",
		);
	});

	it("accepts a saved none proposal only with an empty C background", async () => {
		const fixture = await recordLearning();
		const output = parseRunReflectionOutput(
			JSON.stringify({ status: "none", reason: "No reusable suggestion." }),
			fixture.learning.input,
		);
		const bundle = buildReportTaskBackgrounds(fixture.learning, { source: fixture.learning.source, output });
		const file = writeBackgrounds(fixture.root, bundle);
		expect(readReportTaskBackgrounds(file)).toEqual(bundle);
		writeFileSync(file, JSON.stringify({ ...bundle, backgrounds: { ...bundle.backgrounds, C: "Invented advice." } }));
		expect(() => readReportTaskBackgrounds(file)).toThrow(
			"Saved background metadata and text must match their learning source and reflection.",
		);
	});

	it.each(["B", "C"] as const)("rejects a saved %s background that no longer matches its source", async (group) => {
		const fixture = await recordLearning();
		const bundle = buildReportTaskBackgrounds(fixture.learning, fixture.reflection);
		const file = writeBackgrounds(fixture.root, {
			...bundle,
			backgrounds: { ...bundle.backgrounds, [group]: "Text from a different run." },
		});
		expect(() => readReportTaskBackgrounds(file)).toThrow(
			"Saved background metadata and text must match their learning source and reflection.",
		);
	});

	it("rejects malformed files, relative source paths, and inconsistent saved metadata", async () => {
		const fixture = await recordLearning();
		const bundle = buildReportTaskBackgrounds(fixture.learning, fixture.reflection);
		const file = writeBackgrounds(fixture.root, bundle);
		const invalid: unknown[] = [
			{ ...bundle, version: 2 },
			{ ...bundle, backgrounds: { ...bundle.backgrounds, A: "Unexpected history." } },
			{ ...bundle, learningResultFile: "relative-result.json" },
			{ ...bundle, source: { ...bundle.source, sessionFile: "relative-session.jsonl" } },
			{ ...bundle, learningResultId: "different-result" },
			{ ...bundle, learningTaskId: "different-task" },
			{ ...bundle, source: { ...bundle.source, sessionId: "different-session" } },
			{ ...bundle, source: { ...bundle.source, beforeRunEntryId: "different-boundary" } },
			{ ...bundle, reflection: { ...bundle.reflection, sourceSummaryEntryId: "different-summary" } },
			{ ...bundle, reflection: null },
			{ ...bundle, unexpected: true },
		];
		for (const proposal of invalid) {
			writeFileSync(file, JSON.stringify(proposal));
			expect(() => readReportTaskBackgrounds(file)).toThrow();
		}
		writeFileSync(file, "not JSON");
		expect(() => readReportTaskBackgrounds(file)).toThrow();
	});

	it.each(["candidate", "none"] as const)(
		"injects saved %s backgrounds into the same prompt slot across three fresh task sessions",
		async (status) => {
			const fixture = await recordLearning();
			const reflection =
				status === "candidate"
					? fixture.reflection
					: {
							source: fixture.learning.source,
							output: parseRunReflectionOutput(
								JSON.stringify({ status: "none", reason: "No reusable suggestion." }),
								fixture.learning.input,
							),
						};
			const bundle = buildReportTaskBackgrounds(fixture.learning, reflection);
			const file = writeBackgrounds(fixture.root, bundle);
			const loaded = readReportTaskBackgrounds(file);
			const prompts: Partial<Record<"A" | "B" | "C", string>> = {};
			const sessionIds = new Set<string>();
			for (const group of ["A", "B", "C"] as const) {
				const { result } = await runReportTask({
					taskId: "new-report",
					group,
					task: {
						month: "2026-12",
						reports: [
							{
								month: "2026-12",
								settleAfterPolls: 0,
								outcome: { status: "ready", csv: "month,total\n2026-12,345\n" },
							},
						],
					},
					background: loaded.backgrounds[group],
					budget: defaultReportTaskBudget,
					resultsDir: join(fixture.root, "new-results"),
					createSession: async (tools) => {
						const harness = await createHarness({
							tools: [],
							settings: { retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" },
							sessionManager: SessionManager.create(fixture.root, join(fixture.root, "new-sessions")),
							extensionFactories: [
								evolutionRunTrace,
								(pi) => {
									for (const tool of tools) pi.registerTool(tool);
								},
							],
						});
						harnesses.push(harness);
						sessionIds.add(harness.sessionManager.getSessionId());
						harness.setResponses([
							(context) => {
								const users = context.messages.filter((message) => message.role === "user");
								expect(users).toHaveLength(1);
								prompts[group] = getMessageText(users[0]);
								return fauxAssistantMessage([fauxToolCall("start_export", { month: "2026-12" })], {
									stopReason: "toolUse",
								});
							},
							(context) => {
								const ready = readJob(context, "start_export");
								if (ready.status !== "ready") throw new Error("Expected an immediately ready new report.");
								return fauxAssistantMessage([fauxToolCall("download_report", { fileId: ready.fileId })], {
									stopReason: "toolUse",
								});
							},
							(context) => fauxAssistantMessage(JSON.stringify(readResult(context, "download_report"))),
						]);
						return harness.session;
					},
				});
				expect(result).toMatchObject({
					group,
					background: bundle.backgrounds[group],
					status: "completed",
					verdict: { status: "passed", outcome: "downloaded" },
				});
			}
			expect(sessionIds.size).toBe(3);
			expect(sessionIds.has(fixture.learning.source.sessionId)).toBe(false);
			expect(prompts.A).toContain("Download the 2026-12 report.");
			expect(prompts.A).not.toContain("2026-11");
			expect(prompts.B).toBe(`${prompts.A}\n\nPrior task information:\n${bundle.backgrounds.B}`);
			expect(prompts.C).toBe(
				bundle.backgrounds.C ? `${prompts.A}\n\nPrior task information:\n${bundle.backgrounds.C}` : prompts.A,
			);
			expect(prompts.C).not.toContain(fixture.learning.source.sourceSummaryEntryId);
			expect(prompts.C).not.toContain("2026-11,120");
		},
	);

	it("keeps B's original task/tool/result order and renders only candidate conditions and action for C", async () => {
		const fixture = await recordLearning();
		const originalSession = readFileSync(fixture.record.source.sessionFile, "utf8");
		const bundle = buildReportTaskBackgrounds(fixture.learning, fixture.reflection);
		expect(bundle.backgrounds.A).toBe("");
		expect(bundle.source).toEqual(fixture.learning.source);
		expect(bundle.reflection).toEqual(fixture.reflection.output);
		const history: unknown = JSON.parse(bundle.backgrounds.B);
		expect(history).toMatchObject({
			initialTools: [],
			messages: [
				{
					role: "system",
					toolsAdded: [{ name: "start_export" }, { name: "get_export" }, { name: "download_report" }],
				},
				{ role: "user", content: [{ text: "Download the 2026-11 report and return the downloaded JSON." }] },
				{ role: "assistant", content: [{ id: "start", name: "start_export", arguments: { month: "2026-11" } }] },
				{ role: "toolResult", toolName: "start_export", isError: false },
				{ role: "assistant", content: [{ id: "failed-download", name: "download_report" }] },
				{ role: "toolResult", toolName: "download_report", isError: true },
				{ role: "assistant", content: [{ id: "query", name: "get_export" }] },
				{ role: "toolResult", toolName: "get_export", isError: false },
				{ role: "assistant", content: [{ id: "corrected-download", name: "download_report" }] },
				{ role: "toolResult", toolName: "download_report", isError: false },
				{ role: "assistant", stopReason: "stop" },
			],
		});
		expect(bundle.backgrounds.B).toContain("Unknown fileId");
		expect(bundle.backgrounds.B).toContain("2026-11,120");
		for (const key of ["timestamp", "usage", "durationMs", "provider"])
			expect(bundle.backgrounds.B).not.toContain(`"${key}"`);
		const candidateText: unknown = JSON.parse(bundle.backgrounds.C);
		expect(candidateText).toEqual({
			status: "candidate",
			applicability: fixture.reflection.output.applicability,
			action: fixture.reflection.output.action,
		});
		expect(bundle.backgrounds.C).not.toContain("failed-download");
		expect(bundle.backgrounds.C).not.toContain(fixture.learning.source.sourceSummaryEntryId);
		expect(bundle.backgrounds.C).not.toContain("2026-11,120");
		expect(readFileSync(fixture.record.source.sessionFile, "utf8")).toBe(originalSession);
	});

	it("keeps C empty and records the reason when reflection returns none", async () => {
		const fixture = await recordLearning();
		const output = parseRunReflectionOutput(
			JSON.stringify({ status: "none", reason: "No reusable suggestion." }),
			fixture.learning.input,
		);
		const bundle = buildReportTaskBackgrounds(fixture.learning, { source: fixture.learning.source, output });
		expect(bundle.backgrounds.C).toBe("");
		expect(bundle.backgrounds.B).toBe(fixture.learning.history);
		expect(bundle.reflection).toMatchObject({ status: "none", reason: "No reusable suggestion." });
	});

	it("accepts a candidate loaded from the existing candidate store", async () => {
		const fixture = await recordLearning();
		const saved = saveReflectionCandidate(
			join(fixture.root, "candidates"),
			fixture.reflection.output,
			fixture.reflection.source,
		);
		if (saved.status === "skipped") throw new Error("Expected a stored candidate.");
		const stored = readReflectionCandidate(saved.filePath);
		const bundle = buildReportTaskBackgrounds(fixture.learning, { source: stored.source, output: stored.candidate });
		expect(bundle.backgrounds.C).not.toBe("");
		expect(bundle.reflection).toEqual(stored.candidate);
	});

	it.each([
		{ field: "sessionId", value: "different-session" },
		{ field: "sessionFile", value: resolve(tmpdir(), "different-session.jsonl") },
		{ field: "beforeRunEntryId", value: "different-boundary" },
	] as const)("rejects a mismatched reflection $field", async ({ field, value }) => {
		const fixture = await recordLearning();
		const reflection: ReportRunReflection = {
			...fixture.reflection,
			source: { ...fixture.reflection.source, [field]: value },
		};
		expect(() => buildReportTaskBackgrounds(fixture.learning, reflection)).toThrow(
			"History and reflection must identify the same learning session, boundary, and summary.",
		);
	});

	it("rejects a different summary and rechecks evidence even after source metadata matches", async () => {
		const fixture = await recordLearning();
		expect(() =>
			buildReportTaskBackgrounds(fixture.learning, {
				...fixture.reflection,
				output: { ...fixture.reflection.output, sourceSummaryEntryId: "different-summary" },
			}),
		).toThrow("History and reflection must identify the same learning session, boundary, and summary.");
		expect(() =>
			buildReportTaskBackgrounds(fixture.learning, {
				...fixture.reflection,
				output: {
					...fixture.reflection.output,
					evidence: { failedCallId: "invented", correctedCallId: "corrected-download" },
				},
			}),
		).toThrow("Evidence must identify exactly one failed call and one corrected call in this run.");
	});

	it("rejects a different session even when both sessions reuse the same tool-call IDs", async () => {
		const first = await recordLearning();
		const second = await recordLearning();
		expect(first.reflection.output.evidence).toEqual(second.reflection.output.evidence);
		expect(() =>
			buildReportTaskBackgrounds(first.learning, {
				source: second.reflection.source,
				output: { ...second.reflection.output, sourceSummaryEntryId: first.learning.source.sourceSummaryEntryId },
			}),
		).toThrow("History and reflection must identify the same learning session, boundary, and summary.");
	});

	it.each([
		{ status: "budget_exceeded" },
		{ status: "error" },
		{ verdict: { status: "failed", reason: "Wrong report." } },
		{ source: null },
		{ version: 2 },
	])("rejects ineligible persisted learning results: %j", async (patch) => {
		const fixture = await recordLearning();
		writeFileSync(fixture.resultFile, JSON.stringify({ ...fixture.record, ...patch }));
		expect(() => readReportLearningRun(fixture.resultFile)).toThrow(
			"Learning requires a completed, passed version 1 result with persisted source IDs.",
		);
	});

	it("checks the source session and selected final response instead of only trusting the result envelope", async () => {
		const fixture = await recordLearning();
		writeFileSync(
			fixture.resultFile,
			JSON.stringify({ ...fixture.record, source: { ...fixture.record.source, sessionId: "wrong-session" } }),
		);
		expect(() => readReportLearningRun(fixture.resultFile)).toThrow("The learning source session ID does not match.");
		writeFileSync(fixture.resultFile, JSON.stringify({ ...fixture.record, finalResponse: "Changed final answer." }));
		expect(() => readReportLearningRun(fixture.resultFile)).toThrow(
			"The learning result must match the selected run's completed final response.",
		);
	});

	it("replays inherited tool declarations without including tasks before the selected boundary", async () => {
		const fixture = await recordLearning("OLDER_TASK_SENTINEL");
		const bundle = buildReportTaskBackgrounds(fixture.learning, fixture.reflection);
		const history: unknown = JSON.parse(bundle.backgrounds.B);
		expect(history).toMatchObject({
			initialTools: [{ name: "start_export" }, { name: "get_export" }, { name: "download_report" }],
		});
		expect(bundle.backgrounds.B).not.toContain("OLDER_TASK_SENTINEL");
		expect(bundle.backgrounds.B).not.toContain("OLDER_REPLY_SENTINEL");
		expect(fixture.learning.input.steps).toHaveLength(4);
	});

	it("keeps background strings unchanged when later session entries are appended", async () => {
		const fixture = await recordLearning();
		const bundle = buildReportTaskBackgrounds(fixture.learning, fixture.reflection);
		const original = JSON.stringify(bundle);
		fixture.harness.sessionManager.appendMessage(fauxAssistantMessage("AFTER_LEARNING_SENTINEL"));
		expect(JSON.stringify(bundle)).toBe(original);
		const loadedAgain = readReportLearningRun(fixture.resultFile);
		expect(loadedAgain.history).toBe(bundle.backgrounds.B);
		expect(loadedAgain.history).not.toContain("AFTER_LEARNING_SENTINEL");
	});
});
