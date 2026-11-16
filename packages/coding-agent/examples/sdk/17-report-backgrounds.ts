/**
 * Saves A/B/C background snapshots using an explicitly scripted candidate/none proposal.
 * node packages/coding-agent/examples/sdk/17-report-backgrounds.ts <learning-result.json> --scripted-candidate
 * Use --scripted-none to exercise the empty C background. No model API is called.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	buildReportTaskBackgrounds,
	type ReportRunReflection,
	readReportLearningRun,
} from "./report-task-backgrounds.ts";
import { parseRunReflectionOutput } from "./run-reflection-output.ts";
import { readReflectionCandidate, saveReflectionCandidate } from "./run-reflection-store.ts";

const resultFile = process.argv[2];
const mode = process.argv[3];
// CLI input explicitly labels scripted proposals, rather than implying a real reflection model ran.
if (!resultFile || process.argv.length !== 4 || (mode !== "--scripted-candidate" && mode !== "--scripted-none")) {
	throw new Error("Pass a learning-result file and --scripted-candidate or --scripted-none.");
}
const learning = readReportLearningRun(resultFile);
let proposalJson: string;
if (mode === "--scripted-none") {
	proposalJson = JSON.stringify({ status: "none", reason: "Scripted none exercises the empty-candidate branch." });
} else {
	const failedIndex = learning.input.steps.findIndex(
		(step) => step.call.name === "download_report" && step.result?.message.isError === true,
	);
	const corrected = learning.input.steps
		.slice(failedIndex + 1)
		.find((step) => step.call.name === "download_report" && step.result?.message.isError === false);
	if (failedIndex < 0 || !corrected)
		throw new Error("The scripted candidate needs a failed and corrected report download.");
	proposalJson = JSON.stringify({
		status: "candidate",
		applicability: { toolName: "download_report", condition: "A report export is pending or has become ready." },
		action:
			"If pending, query the current jobId until ready. Download using the fileId from the current ready result, not the jobId.",
		evidence: { failedCallId: learning.input.steps[failedIndex].call.id, correctedCallId: corrected.call.id },
	});
}
const output = parseRunReflectionOutput(proposalJson, learning.input);
const artifactDir = resolve(process.cwd(), ".artifacts/evolution-run-trace/report-export");
const saved = saveReflectionCandidate(join(artifactDir, "candidates"), output, learning.source);
let reflection: ReportRunReflection = { source: learning.source, output };
if (saved.status !== "skipped") {
	const restored = readReflectionCandidate(saved.filePath);
	reflection = { source: restored.source, output: restored.candidate };
}
const backgrounds = buildReportTaskBackgrounds(learning, reflection);
assert.equal(backgrounds.backgrounds.A, "");
assert.equal(backgrounds.backgrounds.C === "", mode === "--scripted-none");
const directory = join(artifactDir, "backgrounds");
mkdirSync(directory, { recursive: true });
const backgroundFile = join(directory, `${randomUUID()}.json`);
writeFileSync(backgroundFile, `${JSON.stringify(backgrounds, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
const restored: unknown = JSON.parse(readFileSync(backgroundFile, "utf8"));
assert.deepEqual(restored, backgrounds);
console.log("Scripted reflection status:", output.status);
console.log("Learning summary:", learning.source.sourceSummaryEntryId);
console.log("B background characters:", backgrounds.backgrounds.B.length);
console.log("C background:", backgrounds.backgrounds.C || "(empty)");
if (saved.status !== "skipped") console.log("Candidate file:", saved.filePath);
console.log("Background file:", backgroundFile);
