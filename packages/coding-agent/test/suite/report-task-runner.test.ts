/** Checks task budgets, cancellation, accounting, and persisted outcomes with the faux provider. */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	type ToolResultMessage,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { reportJobResultSchema } from "../../examples/sdk/report-export.ts";
import {
	defaultReportTaskBudget,
	type ReportTaskOptions,
	runReportTask,
} from "../../examples/sdk/report-task-runner.ts";
import { buildRunReflectionInput } from "../../examples/sdk/run-reflection-input.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("report task runner", () => {
	const roots: string[] = [];
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		for (const root of roots.splice(0)) {
			const target = resolve(root);
			// Recursive cleanup stays within the temporary directories created by this suite.
			if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("pi-report-runner-")) {
				throw new Error("Refusing to remove an unexpected test directory.");
			}
			rmSync(target, { recursive: true, force: true });
		}
	});

	function optionsFor(responses: FauxResponseStep[]): ReportTaskOptions {
		const root = mkdtempSync(join(tmpdir(), "pi-report-runner-"));
		roots.push(root);
		return {
			taskId: "november-report",
			group: "A",
			task: {
				month: "2026-11",
				reports: [
					{
						month: "2026-11",
						settleAfterPolls: 0,
						outcome: { status: "ready", csv: "month,total\n2026-11,120\n" },
					},
				],
			},
			background: "",
			budget: defaultReportTaskBudget,
			resultsDir: join(root, "results"),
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
				harness.setResponses(responses);
				return harness.session;
			},
		};
	}

	function successResponses(): FauxResponseStep[] {
		return [
			fauxAssistantMessage([fauxToolCall("start_export", { month: "2026-11" })], { stopReason: "toolUse" }),
			(context) => {
				const ready = readResult(context, "start_export");
				if (!Check(reportJobResultSchema, ready) || ready.status !== "ready")
					throw new Error("Expected a ready job.");
				return fauxAssistantMessage([fauxToolCall("download_report", { fileId: ready.fileId })], {
					stopReason: "toolUse",
				});
			},
			(context) => fauxAssistantMessage(JSON.stringify(readResult(context, "download_report"))),
		];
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

	it("allows the final answer at the exact tool budget and persists a source-linked outcome", async () => {
		const options = optionsFor(successResponses());
		options.budget = { maxToolAttempts: 2, timeoutMs: 30_000 };
		const { result, resultFile } = await runReportTask(options);
		expect(result).toMatchObject({
			version: 1,
			taskId: "november-report",
			group: "A",
			status: "completed",
			verdict: { status: "passed", outcome: "downloaded" },
			metrics: {
				toolAttempts: 2,
				admittedToolAttempts: 2,
				toolExecutions: 2,
				toolErrors: 0,
				usage: { status: "reported" },
			},
		});
		expect(result.metrics.durationMs).toBeGreaterThanOrEqual(0);
		expect(result.metrics.usage.totalTokens).toBeGreaterThan(0);
		expect(result.metrics.usage.cost.total).toBe(0);
		const restored: unknown = JSON.parse(readFileSync(resultFile, "utf8"));
		expect(restored).toEqual(result);
		if (!result.source?.sessionFile || !result.source.sourceSummaryEntryId)
			throw new Error("Expected persisted source IDs.");
		const source = SessionManager.open(result.source.sessionFile);
		expect(source.getSessionId()).toBe(result.source.sessionId);
		expect(source.getEntry(result.source.sourceSummaryEntryId)).toMatchObject({
			type: "custom",
			customType: "evolution-run",
			data: { toolCallCount: 2, toolErrorCount: 0, aborted: false },
		});
		const input = buildRunReflectionInput(source, result.source.beforeRunEntryId, result.source.sourceSummaryEntryId);
		expect(input.taskMessages).toHaveLength(1);
		expect(input.steps).toHaveLength(2);
	});

	it("blocks the ninth attempt in one model message without executing it", async () => {
		const calls = Array.from({ length: 9 }, (_, index) =>
			fauxToolCall("start_export", { month: "2026-11" }, { id: `call-${index + 1}` }),
		);
		const { result } = await runReportTask(
			optionsFor([
				fauxAssistantMessage(calls, { stopReason: "toolUse" }),
				fauxAssistantMessage("No further work should run."),
			]),
		);
		expect(result).toMatchObject({
			status: "budget_exceeded",
			reason: "tool_attempts",
			metrics: { toolAttempts: 9, admittedToolAttempts: 8, toolExecutions: 8, usage: { status: "incomplete" } },
		});
		expect(result).not.toHaveProperty("verdict");
		const harness = harnesses[0];
		expect(harness.session.isIdle).toBe(true);
		expect(harness.eventsOfType("tool_execution_end").at(-1)).toMatchObject({ toolCallId: "call-9", isError: true });
		expect(harness.eventsOfType("agent_settled")).toEqual([{ type: "agent_settled", aborted: true }]);
	});

	it("charges malformed arguments and unknown tools even though their functions do not execute", async () => {
		const options = optionsFor([
			fauxAssistantMessage(
				[
					fauxToolCall("start_export", {}, { id: "invalid" }),
					fauxToolCall("missing_tool", {}, { id: "unknown" }),
					fauxToolCall("start_export", { month: "2026-11" }, { id: "denied" }),
				],
				{ stopReason: "toolUse" },
			),
		]);
		options.budget = { maxToolAttempts: 2, timeoutMs: 30_000 };
		const { result } = await runReportTask(options);
		expect(result).toMatchObject({
			status: "budget_exceeded",
			reason: "tool_attempts",
			metrics: { toolAttempts: 3, admittedToolAttempts: 2, toolExecutions: 0, toolErrors: 3 },
		});
	});

	it("charges execution errors to the same attempt budget", async () => {
		const options = optionsFor([
			fauxAssistantMessage(
				[fauxToolCall("download_report", { fileId: "wrong" }), fauxToolCall("start_export", { month: "2026-11" })],
				{ stopReason: "toolUse" },
			),
		]);
		options.budget = { maxToolAttempts: 1, timeoutMs: 30_000 };
		const { result } = await runReportTask(options);
		expect(result).toMatchObject({
			status: "budget_exceeded",
			metrics: { toolAttempts: 2, admittedToolAttempts: 1, toolExecutions: 1, toolErrors: 2 },
		});
	});

	it("permits no tool execution when the budget is zero", async () => {
		const options = optionsFor([
			fauxAssistantMessage([fauxToolCall("start_export", { month: "2026-11" })], { stopReason: "toolUse" }),
		]);
		options.budget = { maxToolAttempts: 0, timeoutMs: 30_000 };
		const { result } = await runReportTask(options);
		expect(result).toMatchObject({
			status: "budget_exceeded",
			metrics: { toolAttempts: 1, admittedToolAttempts: 0, toolExecutions: 0 },
		});
	});

	it("cancels a pending model response and waits for its delayed cleanup before returning", async () => {
		let sawAbort = false;
		let cleanedUp = false;
		const options = optionsFor([
			async (_context, streamOptions) => {
				const signal = streamOptions?.signal;
				if (!signal || signal.aborted) throw new Error("Expected an active model request.");
				await new Promise<void>((resolve) => {
					signal.addEventListener(
						"abort",
						() => {
							sawAbort = true;
							setTimeout(() => {
								cleanedUp = true;
								resolve();
							}, 25);
						},
						{ once: true },
					);
				});
				return fauxAssistantMessage("A cancelled response must not be graded.");
			},
		]);
		options.budget = { maxToolAttempts: 8, timeoutMs: 500 };
		const { result, resultFile } = await runReportTask(options);
		expect(sawAbort).toBe(true);
		expect(cleanedUp).toBe(true);
		expect(result).toMatchObject({
			status: "budget_exceeded",
			reason: "timeout",
			metrics: { usage: { status: "incomplete" } },
		});
		expect(result.metrics.durationMs).toBeGreaterThanOrEqual(500);
		expect(result).not.toHaveProperty("verdict");
		expect(harnesses[0].session.isIdle).toBe(true);
		expect(JSON.parse(readFileSync(resultFile, "utf8"))).toEqual(result);
	});

	it("records setup errors without claiming that missing usage means a free completed run", async () => {
		const options = optionsFor([]);
		options.createSession = async () => {
			throw new Error("Fixture session creation failed.");
		};
		const { result, resultFile } = await runReportTask(options);
		expect(result).toMatchObject({
			status: "error",
			reason: "Fixture session creation failed.",
			source: null,
			model: null,
			metrics: { usage: { status: "incomplete" } },
		});
		expect(result).not.toHaveProperty("verdict");
		expect(JSON.parse(readFileSync(resultFile, "utf8"))).toEqual(result);
	});

	it("records provider errors separately from a failed task verdict", async () => {
		const { result } = await runReportTask(
			optionsFor([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Scripted provider failure." })]),
		);
		expect(result).toMatchObject({
			status: "error",
			reason: "Scripted provider failure.",
			metrics: { usage: { status: "incomplete" } },
		});
		expect(result).not.toHaveProperty("verdict");
		const completed = await runReportTask(optionsFor([fauxAssistantMessage("Completed")]));
		expect(completed.result).toMatchObject({ status: "completed", verdict: { status: "failed" } });
	});

	it("does not promote an external cancellation to normal completion", async () => {
		const options = optionsFor([fauxAssistantMessage("Cancelled")]);
		const createSession = options.createSession;
		options.createSession = async (tools) => {
			const session = await createSession(tools);
			session.subscribe((event) => {
				if (event.type === "agent_start") void session.abort();
			});
			return session;
		};
		const { result } = await runReportTask(options);
		expect(result).toMatchObject({ status: "error", metrics: { usage: { status: "incomplete" } } });
		expect(result).not.toHaveProperty("verdict");
	});

	it("uses the same task prompt for each group label, injects only supplied background, and resets sessions", async () => {
		const first = optionsFor([fauxAssistantMessage("Completed")]);
		const firstRun = await runReportTask(first);
		const firstUser = harnesses[0].sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "user");
		const second = optionsFor([fauxAssistantMessage("Completed")]);
		second.group = "C";
		second.background = "Query the current job before downloading.";
		const secondRun = await runReportTask(second);
		const secondUser = harnesses[1].sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "user");
		if (firstUser?.type !== "message" || secondUser?.type !== "message") throw new Error("Expected task prompts.");
		const firstPrompt = getMessageText(firstUser.message);
		const secondPrompt = getMessageText(secondUser.message);
		expect(firstPrompt).not.toContain("2026-11,120");
		expect(firstPrompt).not.toContain(second.background);
		expect(secondPrompt).toBe(`${firstPrompt}\n\nPrior task information:\n${second.background}`);
		expect(firstRun.result.source?.sessionId).not.toBe(secondRun.result.source?.sessionId);
		expect(firstRun.result.id).not.toBe(secondRun.result.id);
		expect(firstRun.result.metrics.toolAttempts).toBe(0);
		expect(secondRun.result.metrics.toolAttempts).toBe(0);
	});

	it("sums reported token categories once and separates provider-reported costs from catalog estimates", async () => {
		const options = optionsFor(successResponses());
		const createSession = options.createSession;
		options.createSession = async (tools) => {
			const session = await createSession(tools);
			let responses = 0;
			session.subscribe((event) => {
				if (event.type !== "message_end" || event.message.role !== "assistant") return;
				const usage: Usage = {
					input: 10,
					output: 5,
					cacheRead: 3,
					cacheWrite: 2,
					reasoning: 1,
					totalTokens: 20,
					cost: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						total: 0.25,
						totalFromProvider: responses++ === 0,
					},
				};
				event.message.usage = usage;
			});
			return session;
		};
		const { result } = await runReportTask(options);
		expect(result.metrics.usage).toEqual({
			status: "reported",
			input: 30,
			output: 15,
			cacheRead: 9,
			cacheWrite: 6,
			totalTokens: 60,
			cost: { providerReported: 0.25, catalogEstimate: 0.5, total: 0.75 },
		});
		expect(harnesses[0].session.getSessionStats().cost).toBe(result.metrics.usage.cost.total);
	});

	it("rejects prior conversation history before issuing a new prompt", async () => {
		const options = optionsFor([fauxAssistantMessage("Must not run")]);
		const createSession = options.createSession;
		options.createSession = async (tools) => {
			const session = await createSession(tools);
			session.sessionManager.appendMessage(fauxAssistantMessage("Old task information"));
			session.refreshContext();
			return session;
		};
		const { result } = await runReportTask(options);
		expect(result).toMatchObject({
			status: "error",
			reason: "The task runner requires a fresh session without prior messages or usage.",
		});
		expect(harnesses[0].faux.state.callCount).toBe(0);
	});

	it.each([
		{ maxToolAttempts: -1, timeoutMs: 30_000 },
		{ maxToolAttempts: 0.5, timeoutMs: 30_000 },
		{ maxToolAttempts: 8, timeoutMs: 0 },
		{ maxToolAttempts: 8, timeoutMs: 2 ** 31 },
	])("rejects invalid budgets before creating a session: %o", async (budget) => {
		const options = optionsFor([]);
		options.budget = budget;
		options.createSession = vi.fn(options.createSession);
		await expect(runReportTask(options)).rejects.toThrow();
		expect(options.createSession).not.toHaveBeenCalled();
	});
});
