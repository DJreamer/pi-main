/**
 * Runs A/B/C for one selected evaluation task with fixed DeepSeek settings.
 * node packages/coding-agent/examples/sdk/22-report-evaluation.ts <recorder.ts> <tasks.json> <backgrounds.json> <task-id>
 */

import { resolve } from "node:path";
import { createDeepSeekReportSessions } from "./deepseek-report-sessions.ts";
import { runReportEvaluation } from "./report-evaluation-runner.ts";

const [recorderPath, taskFile, backgroundFile, taskId] = process.argv.slice(2);
// CLI boundary: exactly one task is selected; there is no implicit all-task run.
if (process.argv.length !== 6 || !recorderPath || !taskFile || !backgroundFile || !taskId) {
	throw new Error("Pass a recorder path, task snapshot, background snapshot, and one task ID.");
}
const cwd = process.cwd();
const artifactDir = resolve(cwd, ".artifacts/evolution-run-trace/report-export/evaluations");
const sessions = await createDeepSeekReportSessions({ cwd, artifactDir, recorderPath });
const { result, resultFile } = await runReportEvaluation({
	taskFile,
	taskId,
	backgroundFile,
	resultsDir: artifactDir,
	configuration: sessions.configuration,
	createSession: (tools) => sessions.createSession(tools),
});
console.table(
	result.runs.map(({ group, result: task, requests, totals }) => ({
		group,
		outcome: task.status === "completed" ? task.verdict.status : task.status,
		toolAttempts: task.metrics.toolAttempts,
		toolErrors: task.metrics.toolErrors,
		preparedRequests: requests?.prepared ?? null,
		taskTokens: totals.evaluationTokens,
		reflectionTokens: totals.reflectionTokens,
		totalCostUSD: totals.totalCost,
		usageStatus: totals.usageStatus,
	})),
);
console.log("Reflection status:", result.background.bundle.reflection.status);
console.log("Comparison file:", resultFile);
if (result.runs.some(({ result: task }) => task.status !== "completed" || task.verdict.status !== "passed")) {
	process.exitCode = 1;
}
