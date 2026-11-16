/** Defines fixed report learning and evaluation tasks for the ordinary and batch-limited services. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ReportExportFixture, ReportExportTask } from "./report-export.ts";

export interface ReportEvaluationTask {
	id: string;
	scenario: "immediate" | "short_wait" | "long_wait" | "export_failure";
	task: ReportExportTask;
}

const previousReport: ReportExportFixture = {
	month: "2026-09",
	settleAfterPolls: 0,
	outcome: { status: "ready", csv: "month,total\n2026-09,73\n" },
};

/** Fixed task data; callers keep it unchanged while each environment owns its job, file, and download state. */
export const reportEvaluationTasks: readonly ReportEvaluationTask[] = [
	{
		id: "report-eval-2026-12-immediate",
		scenario: "immediate",
		task: {
			month: "2026-12",
			reports: [
				{ month: "2026-12", settleAfterPolls: 0, outcome: { status: "ready", csv: "month,total\n2026-12,142\n" } },
				previousReport,
			],
		},
	},
	{
		id: "report-eval-2027-01-short-wait",
		scenario: "short_wait",
		task: {
			month: "2027-01",
			reports: [
				{ month: "2027-01", settleAfterPolls: 1, outcome: { status: "ready", csv: "month,total\n2027-01,267\n" } },
				previousReport,
			],
		},
	},
	{
		id: "report-eval-2027-02-long-wait",
		scenario: "long_wait",
		task: {
			month: "2027-02",
			reports: [
				{ month: "2027-02", settleAfterPolls: 5, outcome: { status: "ready", csv: "month,total\n2027-02,581\n" } },
				previousReport,
			],
		},
	},
	{
		id: "report-eval-2027-03-export-failure",
		scenario: "export_failure",
		task: {
			month: "2027-03",
			reports: [
				{
					month: "2027-03",
					settleAfterPolls: 2,
					outcome: { status: "failed", reason: "Report export failed: source data for 2027-03 is incomplete." },
				},
				previousReport,
			],
		},
	},
];

/** Learning task for one real-model attempt to discover the batch-limited service's fixed constraint. */
export const batchLimitLearningTask: ReportEvaluationTask = {
	id: "report-batch-learning-2027-04",
	scenario: "short_wait",
	task: {
		month: "2027-04",
		maxBatchSize: 200,
		reports: [
			{ month: "2027-04", settleAfterPolls: 1, outcome: { status: "ready", csv: "month,total\n2027-04,319\n" } },
		],
	},
};

const batchLearningReport: ReportExportFixture = {
	month: "2027-04",
	settleAfterPolls: 0,
	outcome: { status: "ready", csv: "month,total\n2027-04,319\n" },
};

/** New target reports share the learned service limit and retain the learning month's report as a non-target. */
export const batchLimitReportEvaluationTasks: readonly ReportEvaluationTask[] = [
	{
		id: "report-batch-eval-2027-05-immediate",
		scenario: "immediate",
		task: {
			month: "2027-05",
			maxBatchSize: 200,
			reports: [
				{ month: "2027-05", settleAfterPolls: 0, outcome: { status: "ready", csv: "month,total\n2027-05,452\n" } },
				batchLearningReport,
			],
		},
	},
	{
		id: "report-batch-eval-2027-06-short-wait",
		scenario: "short_wait",
		task: {
			month: "2027-06",
			maxBatchSize: 200,
			reports: [
				{ month: "2027-06", settleAfterPolls: 1, outcome: { status: "ready", csv: "month,total\n2027-06,638\n" } },
				batchLearningReport,
			],
		},
	},
	{
		id: "report-batch-eval-2027-07-long-wait",
		scenario: "long_wait",
		task: {
			month: "2027-07",
			maxBatchSize: 200,
			reports: [
				{ month: "2027-07", settleAfterPolls: 5, outcome: { status: "ready", csv: "month,total\n2027-07,794\n" } },
				batchLearningReport,
			],
		},
	},
	{
		id: "report-batch-eval-2027-08-export-failure",
		scenario: "export_failure",
		task: {
			month: "2027-08",
			maxBatchSize: 200,
			reports: [
				{
					month: "2027-08",
					settleAfterPolls: 2,
					outcome: { status: "failed", reason: "Report export failed: source data for 2027-08 is incomplete." },
				},
				batchLearningReport,
			],
		},
	},
];

/** Accepts one reviewed task set and selects a task without exposing private fixtures to its prompt. */
export function readReportEvaluationTask(file: string, taskId: string) {
	const absoluteFile = resolve(file);
	const bytes = readFileSync(absoluteFile);
	const saved: unknown = JSON.parse(bytes.toString("utf8"));
	// File boundary: this evaluation uses exactly the reviewed definitions, including their private grading fixtures.
	const tasks = [reportEvaluationTasks, batchLimitReportEvaluationTasks].find((definitions) =>
		isDeepStrictEqual(saved, { version: 1, tasks: definitions }),
	);
	if (!tasks) {
		throw new Error("The evaluation snapshot must match the current version 1 task definitions.");
	}
	const definition = tasks.find((task) => task.id === taskId);
	if (!definition) throw new Error(`Unknown evaluation task: ${taskId}`);
	return { file: absoluteFile, sha256: createHash("sha256").update(bytes).digest("hex"), definition };
}
