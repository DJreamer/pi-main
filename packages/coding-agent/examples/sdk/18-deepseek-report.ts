/**
 * Runs one report task with DeepSeek Flash using fixed request and tool budgets.
 * From a built source checkout with DeepSeek credentials configured:
 * node packages/coding-agent/examples/sdk/18-deepseek-report.ts .pi/extensions/evolution-run-trace.ts
 * Append <backgrounds.json> <A|B|C> to select a group from one saved background bundle.
 */

import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDeepSeekReportSessions, type ReportSessionRequests } from "./deepseek-report-sessions.ts";
import { type ReportTaskBackgrounds, readReportTaskBackgrounds } from "./report-task-backgrounds.ts";
import { defaultReportTaskBudget, runReportTask } from "./report-task-runner.ts";

const recorderPath = process.argv[2];
const backgroundFile = process.argv[3];
let group: "A" | "B" | "C" = "A";
let selection: { file: string; bundle: ReportTaskBackgrounds } | undefined;
// CLI input accepts the standalone A task or one explicit bundle/group pair.
if (!recorderPath || (process.argv.length !== 3 && process.argv.length !== 5)) {
	throw new Error("Pass a recorder extension path, optionally followed by a background file and A, B, or C.");
}
if (process.argv.length === 5) {
	if (!backgroundFile) throw new Error("The background file path must not be empty.");
	const selectedGroup = process.argv[4];
	if (selectedGroup !== "A" && selectedGroup !== "B" && selectedGroup !== "C") {
		throw new Error("The background group must be A, B, or C.");
	}
	group = selectedGroup;
	selection = { file: resolve(backgroundFile), bundle: readReportTaskBackgrounds(backgroundFile) };
}

const cwd = process.cwd();
const artifactDir = resolve(cwd, ".artifacts/evolution-run-trace/report-export/deepseek");
const sessions = await createDeepSeekReportSessions({ cwd, artifactDir, recorderPath });
const requests: ReportSessionRequests[] = [];
const { result, resultFile } = await runReportTask({
	taskId: "report-2026-09-deepseek",
	group,
	task: {
		month: "2026-09",
		reports: [
			{ month: "2026-09", settleAfterPolls: 1, outcome: { status: "ready", csv: "month,total\n2026-09,73\n" } },
		],
	},
	background: selection?.bundle.backgrounds[group] ?? "",
	budget: defaultReportTaskBudget,
	resultsDir: join(artifactDir, "results"),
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
			backgroundSelection: selection
				? {
						file: selection.file,
						group,
						learningResultId: selection.bundle.learningResultId,
						learningTaskId: selection.bundle.learningTaskId,
						source: selection.bundle.source,
						reflectionStatus: selection.bundle.reflection.status,
						reflectionRecord: selection.bundle.reflectionRecord ?? null,
					}
				: null,
			providerRequests: requests[0]?.prepared ?? 0,
			responseStatuses: requests[0]?.responseStatuses ?? [],
			resultFile,
		},
		null,
		2,
	)}\n`,
	{ encoding: "utf8", flag: "wx" },
);
console.log("Task result:", JSON.stringify(result, null, 2));
console.log("Result file:", resultFile);
console.log("Execution file:", executionFile);
if (result.status !== "completed" || result.verdict.status !== "passed") process.exitCode = 1;
