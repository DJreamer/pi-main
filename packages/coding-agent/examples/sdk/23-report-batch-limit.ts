/**
 * Saves new batch-limit evaluation tasks and runs their separate learning task once with DeepSeek.
 * node packages/coding-agent/examples/sdk/23-report-batch-limit.ts .pi/extensions/evolution-run-trace.ts
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDeepSeekReportSessions, type ReportSessionRequests } from "./deepseek-report-sessions.ts";
import {
	batchLimitLearningTask,
	batchLimitReportEvaluationTasks,
	readReportEvaluationTask,
} from "./report-evaluation-tasks.ts";
import { defaultReportTaskBudget, runReportTask } from "./report-task-runner.ts";

const recorderPath = process.argv[2];
if (!recorderPath || process.argv.length !== 3) throw new Error("Pass one recorder extension path.");

const cwd = process.cwd();
const artifactDir = resolve(cwd, ".artifacts/evolution-run-trace/report-export/batch-limit");
mkdirSync(artifactDir, { recursive: true });
const taskSnapshot = { version: 1, tasks: batchLimitReportEvaluationTasks };
const taskFile = join(artifactDir, `${randomUUID()}-tasks.json`);
writeFileSync(taskFile, `${JSON.stringify(taskSnapshot, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
assert.deepEqual(JSON.parse(readFileSync(taskFile, "utf8")), taskSnapshot);
for (const task of batchLimitReportEvaluationTasks) {
	assert.deepEqual(readReportEvaluationTask(taskFile, task.id).definition, task);
}

const sessions = await createDeepSeekReportSessions({ cwd, artifactDir, recorderPath });
const requests: ReportSessionRequests[] = [];
const { result, resultFile } = await runReportTask({
	taskId: batchLimitLearningTask.id,
	group: "A",
	task: batchLimitLearningTask.task,
	background: "",
	budget: defaultReportTaskBudget,
	resultsDir: join(artifactDir, "learning"),
	createSession: async (tools) => {
		const created = await sessions.createSession(tools);
		requests.push(created.requests);
		return created.session;
	},
});
const executionFile = join(artifactDir, `${result.id}-execution.json`);
writeFileSync(
	executionFile,
	`${JSON.stringify(
		{
			version: 1,
			resultId: result.id,
			...sessions.configuration,
			budget: defaultReportTaskBudget,
			learningTask: batchLimitLearningTask,
			taskFile,
			resultFile,
			requests: requests[0] ?? null,
		},
		null,
		2,
	)}\n`,
	{ encoding: "utf8", flag: "wx" },
);
console.log("Learning result:", JSON.stringify(result, null, 2));
console.log("Result file:", resultFile);
console.log("Task definitions:", taskFile);
console.log("Execution file:", executionFile);
if (result.status !== "completed" || result.verdict.status !== "passed") process.exitCode = 1;
