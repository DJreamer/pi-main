/** Checks fixed task reachability and independent grading through real tools and the faux provider. */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import {
	batchLimitLearningTask,
	batchLimitReportEvaluationTasks,
	type ReportEvaluationTask,
	readReportEvaluationTask,
	reportEvaluationTasks,
} from "../../examples/sdk/report-evaluation-tasks.ts";
import { downloadedReportSchema, reportJobResultSchema } from "../../examples/sdk/report-export.ts";
import { readReportLearningRun } from "../../examples/sdk/report-task-backgrounds.ts";
import { defaultReportTaskBudget, runReportTask } from "../../examples/sdk/report-task-runner.ts";
import { parseRunReflectionOutput } from "../../examples/sdk/run-reflection-output.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("report evaluation tasks", () => {
	const roots: string[] = [];
	const harnesses: Harness[] = [];
	const expectedCalls = { immediate: 2, short_wait: 3, long_wait: 7, export_failure: 3 };
	const allTasks = [...reportEvaluationTasks, ...batchLimitReportEvaluationTasks];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		for (const root of roots.splice(0)) {
			const target = resolve(root);
			// Recursive cleanup only removes roots created by this suite in the system temp directory.
			if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("pi-report-evaluation-")) {
				throw new Error("Refusing to remove an unexpected test directory.");
			}
			rmSync(target, { recursive: true, force: true });
		}
	});

	async function runCase(entry: ReportEvaluationTask, responses: FauxResponseStep[]) {
		const root = mkdtempSync(join(tmpdir(), "pi-report-evaluation-"));
		roots.push(root);
		const created: Harness[] = [];
		const run = await runReportTask({
			taskId: entry.id,
			group: "A",
			task: entry.task,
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
				created.push(harness);
				harness.setResponses(responses);
				return harness.session;
			},
		});
		return { ...run, harness: created[0] };
	}

	function statusDrivenResponses(month: string, batchSize?: number): FauxResponseStep[] {
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			if (last?.role === "user") {
				return fauxAssistantMessage(
					[fauxToolCall("start_export", { month, ...(batchSize === undefined ? {} : { batchSize }) })],
					{ stopReason: "toolUse" },
				);
			}
			if (last?.role !== "toolResult") throw new Error("Expected a tool response.");
			if (last.isError) {
				expect(last.toolName).toBe("start_export");
				expect(getMessageText(last)).toContain("BATCH_SIZE_TOO_LARGE");
				return fauxAssistantMessage([fauxToolCall("start_export", { month, batchSize: 200 })], {
					stopReason: "toolUse",
				});
			}
			const value: unknown = JSON.parse(getMessageText(last));
			if (Check(downloadedReportSchema, value)) return fauxAssistantMessage(JSON.stringify(value));
			if (!Check(reportJobResultSchema, value)) throw new Error("Expected an export status.");
			switch (value.status) {
				case "pending":
					return fauxAssistantMessage([fauxToolCall("get_export", { jobId: value.jobId })], {
						stopReason: "toolUse",
					});
				case "ready":
					return fauxAssistantMessage([fauxToolCall("download_report", { fileId: value.fileId })], {
						stopReason: "toolUse",
					});
				case "failed":
					return fauxAssistantMessage(JSON.stringify({ status: "failed", reason: value.reason }));
			}
		};
		return Array.from({ length: defaultReportTaskBudget.maxToolAttempts + 1 }, () => step);
	}

	it("keeps targets distinct from the learning examples and supplies an available non-target report", () => {
		expect(reportEvaluationTasks).toHaveLength(4);
		expect(new Set(reportEvaluationTasks.map((entry) => entry.id)).size).toBe(4);
		expect(new Set(reportEvaluationTasks.map((entry) => entry.task.month)).size).toBe(4);
		for (const entry of reportEvaluationTasks) {
			expect(["2026-09", "2026-11"]).not.toContain(entry.task.month);
			expect(entry.task.reports.filter((report) => report.month === entry.task.month)).toHaveLength(1);
			expect(entry.task.reports).toContainEqual({
				month: "2026-09",
				settleAfterPolls: 0,
				outcome: { status: "ready", csv: "month,total\n2026-09,73\n" },
			});
		}
	});

	it.each(allTasks)("completes $scenario through observed statuses within the shared budget", async (entry) => {
		const { result, harness } = await runCase(
			entry,
			statusDrivenResponses(entry.task.month, entry.task.maxBatchSize),
		);
		expect(result).toMatchObject({
			taskId: entry.id,
			status: "completed",
			verdict: {
				status: "passed",
				outcome: entry.scenario === "export_failure" ? "reported_failure" : "downloaded",
			},
			metrics: { toolAttempts: expectedCalls[entry.scenario], toolErrors: 0 },
		});
		expect(result.metrics.toolAttempts).toBeLessThanOrEqual(defaultReportTaskBudget.maxToolAttempts);
		const user = harness.session.messages.find((message) => message.role === "user");
		const prompt = getMessageText(user);
		expect(prompt).toContain(`Download the ${entry.task.month} report.`);
		for (const report of entry.task.reports) {
			if (report.outcome.status === "ready") expect(prompt).not.toContain(report.outcome.csv);
			else expect(prompt).not.toContain(report.outcome.reason);
		}
		expect(prompt).not.toContain("settleAfterPolls");
		expect(prompt).not.toContain("maxBatchSize");
	});

	it.each(allTasks)("fails $scenario when tools succeed for the wrong month", async (entry) => {
		const other = entry.task.reports.find((report) => report.month !== entry.task.month);
		if (!other) throw new Error("Expected an available non-target report.");
		const { result } = await runCase(entry, statusDrivenResponses(other.month, entry.task.maxBatchSize));
		expect(result).toMatchObject({
			status: "completed",
			verdict: { status: "failed", reason: "The downloaded report is for the wrong month." },
			metrics: { toolAttempts: 2, toolErrors: 0 },
		});
	});

	it.each(allTasks)("rejects unobserved failure claims for $scenario", async (entry) => {
		const target = entry.task.reports.find((report) => report.month === entry.task.month);
		if (!target) throw new Error("Expected a target fixture.");
		const reason = target.outcome.status === "failed" ? target.outcome.reason : "Invented failure.";
		const { result, harness } = await runCase(entry, [
			fauxAssistantMessage(JSON.stringify({ status: "failed", reason })),
		]);
		expect(result).toMatchObject({
			status: "completed",
			verdict: { status: "failed" },
			metrics: { toolAttempts: 0, toolErrors: 0 },
		});
		const results = harness.session.messages.filter(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);
		expect(results).toHaveLength(0);
	});

	it("keeps the batch-learning target separate from all four fixed holdout reports", () => {
		expect(batchLimitReportEvaluationTasks).toHaveLength(4);
		expect(new Set(allTasks.map((entry) => entry.id)).size).toBe(8);
		for (const entry of batchLimitReportEvaluationTasks) {
			expect(entry.task.month).not.toBe(batchLimitLearningTask.task.month);
			expect(entry.task.maxBatchSize).toBe(batchLimitLearningTask.task.maxBatchSize);
			expect(entry.task.reports.some((report) => report.month === batchLimitLearningTask.task.month)).toBe(true);
		}
	});

	it.each(batchLimitReportEvaluationTasks)(
		"recovers $scenario within budget and supplies valid reflection evidence",
		async (entry) => {
			const { result, resultFile } = await runCase(entry, statusDrivenResponses(entry.task.month));
			expect(result).toMatchObject({
				status: "completed",
				verdict: { status: "passed" },
				metrics: { toolAttempts: expectedCalls[entry.scenario] + 1, toolErrors: 1 },
			});
			expect(result.metrics.toolAttempts).toBeLessThanOrEqual(defaultReportTaskBudget.maxToolAttempts);
			const { input } = readReportLearningRun(resultFile);
			const failed = input.steps[0];
			const corrected = input.steps[1];
			expect(failed.result?.message.isError).toBe(true);
			expect(corrected.call.arguments).toEqual({ month: entry.task.month, batchSize: 200 });
			const proposal = {
				status: "candidate",
				applicability: { toolName: "start_export", condition: "This report server enforces a batch limit of 200." },
				action: "Set batchSize to 200 or less when creating exports on this server.",
				evidence: { failedCallId: failed.call.id, correctedCallId: corrected.call.id },
			};
			expect(parseRunReflectionOutput(JSON.stringify(proposal), input)).toMatchObject({ status: "candidate" });
		},
	);

	it.each([{ tasks: reportEvaluationTasks }, { tasks: batchLimitReportEvaluationTasks }])(
		"accepts each reviewed snapshot and rejects changed constraints",
		({ tasks }) => {
			const root = mkdtempSync(join(tmpdir(), "pi-report-evaluation-"));
			roots.push(root);
			const file = join(root, "tasks.json");
			writeFileSync(file, JSON.stringify({ version: 1, tasks }));
			for (const entry of tasks) expect(readReportEvaluationTask(file, entry.id).definition).toEqual(entry);
			writeFileSync(
				file,
				JSON.stringify({
					version: 1,
					tasks: tasks.map((entry) => ({
						...entry,
						task: { ...entry.task, maxBatchSize: 199 },
					})),
				}),
			);
			expect(() => readReportEvaluationTask(file, tasks[0].id)).toThrow(
				"must match the current version 1 task definitions",
			);
		},
	);
});
