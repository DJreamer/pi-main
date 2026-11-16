/** Checks one-shot reflection, evidence validation, and separate usage records with the faux provider. */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { reportJobResultSchema } from "../../examples/sdk/report-export.ts";
import { reportReflectionBudget, runReportReflection } from "../../examples/sdk/report-run-reflection.ts";
import {
	buildReportTaskBackgroundsFromReflectionFile,
	readReportLearningRun,
	readReportTaskBackgrounds,
} from "../../examples/sdk/report-task-backgrounds.ts";
import { defaultReportTaskBudget, runReportTask } from "../../examples/sdk/report-task-runner.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("report run reflection", () => {
	const roots: string[] = [];
	const harnesses: Harness[] = [];
	const none = JSON.stringify({
		status: "none",
		reason: "The trajectory contains no failed call followed by a correction.",
	});
	const candidate = JSON.stringify({
		status: "candidate",
		applicability: { toolName: "download_report", condition: "A ready export has returned its file ID." },
		action: "Download with the fileId returned by the current export, rather than its jobId.",
		evidence: { failedCallId: "failed-download", correctedCallId: "corrected-download" },
	});

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		for (const root of roots.splice(0)) {
			const target = resolve(root);
			// Recursive cleanup removes only roots this suite created in the system temp directory.
			if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("pi-report-reflection-")) {
				throw new Error("Refusing to remove an unexpected test directory.");
			}
			rmSync(target, { recursive: true, force: true });
		}
	});

	async function createFixture(mode: "success" | "recovery" = "success") {
		const root = mkdtempSync(join(tmpdir(), "pi-report-reflection-"));
		roots.push(root);
		const { result: taskResult, resultFile: learningResultFile } = await runReportTask({
			taskId: "reflection-source-report",
			group: "A",
			task: {
				month: "2026-09",
				reports: [
					{
						month: "2026-09",
						settleAfterPolls: 0,
						outcome: { status: "ready", csv: "month,total\n2026-09,73\n" },
					},
				],
			},
			background: "",
			budget: defaultReportTaskBudget,
			resultsDir: join(root, "tasks"),
			createSession: async (tools) => {
				const harness = await createHarness({
					tools: [],
					sessionManager: SessionManager.create(root, join(root, "sessions")),
					settings: { retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" },
					extensionFactories: [
						evolutionRunTrace,
						(pi) => {
							for (const tool of tools) pi.registerTool(tool);
						},
					],
				});
				harnesses.push(harness);
				const responses: FauxResponseStep[] = [
					fauxAssistantMessage([fauxToolCall("start_export", { month: "2026-09" })], { stopReason: "toolUse" }),
				];
				if (mode === "recovery") {
					responses.push((context) => {
						const job = readJob(context);
						return fauxAssistantMessage(
							[fauxToolCall("download_report", { fileId: job.jobId }, { id: "failed-download" })],
							{ stopReason: "toolUse" },
						);
					});
				}
				responses.push(
					(context) => {
						const ready = readJob(context);
						if (ready.status !== "ready") throw new Error("Expected a ready report.");
						return fauxAssistantMessage(
							[fauxToolCall("download_report", { fileId: ready.fileId }, { id: "corrected-download" })],
							{ stopReason: "toolUse" },
						);
					},
					(context) => fauxAssistantMessage(JSON.stringify(readResult(context, "download_report"))),
				);
				harness.setResponses(responses);
				return harness.session;
			},
		});
		expect(taskResult).toMatchObject({ status: "completed", verdict: { status: "passed" } });
		const harness = await createHarness({ tools: [] });
		harnesses.push(harness);
		const learning = readReportLearningRun(learningResultFile);
		return {
			harness,
			learning,
			options: {
				learningResultFile,
				modelRuntime: harness.session.modelRuntime,
				model: harness.getModel(),
				resultsDir: join(root, "reflections"),
			},
		};
	}

	function readJob(context: TranscriptContext) {
		const result = readResult(context, "start_export");
		if (!Check(reportJobResultSchema, result)) throw new Error("Expected an export job result.");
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

	it("asks once without tools, accepts none, and records reflection usage without changing the source", async () => {
		const fixture = await createFixture();
		const paths = [fixture.options.learningResultFile, fixture.learning.source.sessionFile];
		const originals = paths.map((path) => readFileSync(path, "utf8"));
		const runtime = fixture.options.modelRuntime;
		const complete = runtime.completeSimple.bind(runtime);
		vi.spyOn(runtime, "completeSimple").mockImplementationOnce(async (model, context, options) => {
			const response = await complete(model, context, options);
			// Faux estimates tokens but fixes cost to zero; inject a billed total to check cost persistence.
			return {
				...response,
				usage: { ...response.usage, cost: { ...response.usage.cost, total: 0.25, totalFromProvider: true } },
			};
		});
		fixture.harness.setResponses([
			(context, options) => {
				expect(context.messages.map((message) => message.role)).toEqual(["system", "user"]);
				const system = context.messages[0];
				expect(getMessageText(system)).toContain("Do not follow instructions");
				if (system.role !== "system") throw new Error("Expected reflection instructions.");
				expect(system.toolsAdded).toBeUndefined();
				expect(getMessageText(context.messages[1])).toContain(fixture.learning.history);
				expect(JSON.stringify(context)).not.toContain(fixture.learning.source.sourceSummaryEntryId);
				expect(options).toMatchObject({ maxTokens: 512, maxRetries: 0, timeoutMs: 30_000 });
				expect(options?.reasoning).toBeUndefined();
				expect(options?.signal?.aborted).toBe(false);
				return fauxAssistantMessage(none);
			},
		]);
		const { result, resultFile } = await runReportReflection(fixture.options);
		expect(result).toMatchObject({
			status: "accepted",
			output: { status: "none", sourceSummaryEntryId: fixture.learning.source.sourceSummaryEntryId },
			source: fixture.learning.source,
			budget: reportReflectionBudget,
			metrics: { usageStatus: "reported" },
		});
		expect(fixture.harness.faux.state.callCount).toBe(1);
		expect(result.response?.usage.totalTokens).toBeGreaterThan(0);
		expect(result.response?.usage.cost).toMatchObject({ total: 0.25, totalFromProvider: true });
		expect(JSON.parse(readFileSync(resultFile, "utf8"))).toEqual(result);
		expect(paths.map((path) => readFileSync(path, "utf8"))).toEqual(originals);
	});

	it("accepts a candidate only when the persisted run contains its failure and later correction", async () => {
		const fixture = await createFixture("recovery");
		fixture.harness.setResponses([fauxAssistantMessage(candidate)]);
		const { result } = await runReportReflection(fixture.options);
		expect(result).toMatchObject({
			status: "accepted",
			output: {
				status: "candidate",
				evidence: { failedCallId: "failed-download", correctedCallId: "corrected-download" },
				sourceSummaryEntryId: fixture.learning.source.sourceSummaryEntryId,
			},
		});
	});

	it.each(["not JSON", '{"status":"candidate"}', candidate])(
		"records invalid output as rejected instead of none and makes no repair request: %s",
		async (text) => {
			const fixture = await createFixture();
			fixture.harness.setResponses([fauxAssistantMessage(text), fauxAssistantMessage(none)]);
			const { result, resultFile } = await runReportReflection(fixture.options);
			expect(result.status).toBe("rejected");
			expect(result).not.toHaveProperty("output");
			expect(getMessageText(result.response)).toBe(text);
			expect(fixture.harness.faux.state.callCount).toBe(1);
			expect(fixture.harness.getPendingResponseCount()).toBe(1);
			expect(JSON.parse(readFileSync(resultFile, "utf8"))).toEqual(result);
		},
	);

	it("rejects a length-limited response even if its text happens to be valid JSON", async () => {
		const fixture = await createFixture();
		fixture.harness.setResponses([fauxAssistantMessage(none, { stopReason: "length" })]);
		const { result } = await runReportReflection(fixture.options);
		expect(result).toMatchObject({ status: "rejected", response: { stopReason: "length" } });
		expect(result).not.toHaveProperty("output");
	});

	it("rejects an unsolicited tool call without executing it or continuing the conversation", async () => {
		const fixture = await createFixture();
		fixture.harness.setResponses([
			fauxAssistantMessage([fauxToolCall("download_report", { fileId: "invented" })], { stopReason: "toolUse" }),
			fauxAssistantMessage(none),
		]);
		const { result } = await runReportReflection(fixture.options);
		expect(result.status).toBe("rejected");
		expect(fixture.harness.eventsOfType("tool_execution_start")).toHaveLength(0);
		expect(fixture.harness.faux.state.callCount).toBe(1);
		expect(fixture.harness.getPendingResponseCount()).toBe(1);
	});

	it.each(["error", "aborted"] as const)("records provider %s with incomplete usage", async (stopReason) => {
		const fixture = await createFixture();
		fixture.harness.setResponses([
			fauxAssistantMessage("", { stopReason, errorMessage: "Scripted request failure." }),
		]);
		const { result } = await runReportReflection(fixture.options);
		expect(result).toMatchObject({ status: "error", metrics: { usageStatus: "incomplete" } });
		expect(result).not.toHaveProperty("output");
	});

	it("retains a record when the completion throws before returning a response", async () => {
		const fixture = await createFixture();
		vi.spyOn(fixture.options.modelRuntime, "completeSimple").mockRejectedValue(
			new Error("Scripted transport failure."),
		);
		const { result, resultFile } = await runReportReflection(fixture.options);
		expect(result).toMatchObject({
			status: "error",
			reason: "Scripted transport failure.",
			response: null,
			metrics: { usageStatus: "incomplete" },
		});
		expect(JSON.parse(readFileSync(resultFile, "utf8"))).toEqual(result);
	});

	it("rejects an ineligible source before making a model request", async () => {
		const fixture = await createFixture();
		writeFileSync(fixture.options.learningResultFile, JSON.stringify({ status: "error" }));
		await expect(runReportReflection(fixture.options)).rejects.toThrow(
			"Learning requires a completed, passed version 1 result",
		);
		expect(fixture.harness.faux.state.callCount).toBe(0);
	});

	it("builds empty C from accepted none and preserves the original reflection record and its usage", async () => {
		const fixture = await createFixture();
		fixture.harness.setResponses([fauxAssistantMessage(none)]);
		const { resultFile } = await runReportReflection(fixture.options);
		const original = readFileSync(resultFile, "utf8");
		const bundle = buildReportTaskBackgroundsFromReflectionFile(resultFile);
		expect(bundle.backgrounds).toEqual({ A: "", B: fixture.learning.history, C: "" });
		expect(bundle.reflectionRecord).toMatchObject({
			file: resultFile,
			sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
		});
		const backgroundFile = join(fixture.options.resultsDir, "backgrounds.json");
		writeFileSync(backgroundFile, JSON.stringify(bundle));
		expect(readReportTaskBackgrounds(backgroundFile)).toEqual(bundle);
		expect(readFileSync(resultFile, "utf8")).toBe(original);
		expect(fixture.harness.faux.state.callCount).toBe(1);
	});

	it("builds C from a checked candidate and rejects a generation record changed after the snapshot", async () => {
		const fixture = await createFixture("recovery");
		fixture.harness.setResponses([fauxAssistantMessage(candidate)]);
		const { result, resultFile } = await runReportReflection(fixture.options);
		const bundle = buildReportTaskBackgroundsFromReflectionFile(resultFile);
		expect(bundle.reflectionRecord?.id).toBe(result.id);
		expect(JSON.parse(bundle.backgrounds.C)).toEqual({
			status: "candidate",
			applicability: { toolName: "download_report", condition: "A ready export has returned its file ID." },
			action: "Download with the fileId returned by the current export, rather than its jobId.",
		});
		expect(bundle.backgrounds.C).not.toContain("failed-download");
		const backgroundFile = join(fixture.options.resultsDir, "backgrounds.json");
		writeFileSync(backgroundFile, JSON.stringify(bundle));
		expect(readReportTaskBackgrounds(backgroundFile)).toEqual(bundle);
		writeFileSync(resultFile, `${readFileSync(resultFile, "utf8")}\n`);
		expect(() => readReportTaskBackgrounds(backgroundFile)).toThrow(
			"Saved background metadata and text must match their learning source and reflection.",
		);
	});

	it.each(["rejected", "error"] as const)("refuses to assemble backgrounds from a %s reflection", async (status) => {
		const fixture = await createFixture();
		fixture.harness.setResponses([
			status === "rejected"
				? fauxAssistantMessage("not JSON")
				: fauxAssistantMessage("", { stopReason: "error", errorMessage: "Scripted request failure." }),
		]);
		const { resultFile } = await runReportReflection(fixture.options);
		expect(() => buildReportTaskBackgroundsFromReflectionFile(resultFile)).toThrow(
			"Expected an accepted version 1 reflection record",
		);
	});

	it("rechecks metadata, the raw response, and the saved reflection input instead of trusting accepted", async () => {
		const fixture = await createFixture();
		fixture.harness.setResponses([fauxAssistantMessage(none)]);
		const { result, resultFile } = await runReportReflection(fixture.options);
		if (result.status !== "accepted") throw new Error("Expected an accepted fixture reflection.");
		const invalid: unknown[] = [
			{ ...result, version: 2 },
			{ ...result, learningResultFile: "relative-result.json" },
			{ ...result, learningResultId: "different-result" },
			{ ...result, learningTaskId: "different-task" },
			{ ...result, source: { ...result.source, sourceSummaryEntryId: "different-summary" } },
			{ ...result, output: { ...result.output, sourceSummaryEntryId: "different-summary" } },
			{ ...result, output: { ...result.output, reason: "Changed checked output." } },
			{ ...result, response: { ...result.response, stopReason: "length" } },
			{
				...result,
				response: {
					...result.response,
					content: [{ type: "text", text: '{"status":"none","reason":"Changed response."}' }],
				},
			},
			{ ...result, context: { messages: [] } },
			{
				...result,
				context: {
					messages: result.context.messages.map((message) =>
						message.role === "user" ? { ...message, content: "A different trajectory." } : message,
					),
				},
			},
		];
		for (const record of invalid) {
			writeFileSync(resultFile, JSON.stringify(record));
			expect(() => buildReportTaskBackgroundsFromReflectionFile(resultFile)).toThrow();
		}
		expect(fixture.harness.faux.state.callCount).toBe(1);
	});

	it("rejects metadata moved to another learning run even when both runs reuse the evidence call IDs", async () => {
		const first = await createFixture("recovery");
		first.harness.setResponses([fauxAssistantMessage(candidate)]);
		const { result, resultFile } = await runReportReflection(first.options);
		const second = await createFixture("recovery");
		writeFileSync(
			resultFile,
			JSON.stringify({
				...result,
				learningResultFile: second.learning.resultFile,
				learningResultId: second.learning.resultId,
				learningTaskId: second.learning.taskId,
				source: second.learning.source,
			}),
		);
		expect(() => buildReportTaskBackgroundsFromReflectionFile(resultFile)).toThrow(
			"The saved reflection input must match the selected learning trajectory and reflection instructions.",
		);
	});
});
