/**
 * Asks DeepSeek Flash for one checked reflection without running report tools or publishing advice.
 * node packages/coding-agent/examples/sdk/19-report-reflection.ts <learning-result.json>
 */

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runReportReflection } from "./report-run-reflection.ts";

const learningResultFile = process.argv[2];
// The source result is required CLI input, with no additional options.
if (!learningResultFile || process.argv.length !== 3) throw new Error("Pass one completed report-task result file.");

const modelRuntime = await ModelRuntime.create({
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
assert.ok(await modelRuntime.checkAuth("deepseek"), "Configure DeepSeek credentials with pi auth login deepseek.");
const model = modelRuntime.getModel("deepseek", "deepseek-flash");
assert.ok(model, "The built-in DeepSeek Flash model must exist.");
assert.equal(model.baseUrl, "https://api.deepseek.com");

const { result, resultFile } = await runReportReflection({
	learningResultFile,
	modelRuntime,
	model,
	resultsDir: resolve(process.cwd(), ".artifacts/evolution-run-trace/report-export/reflections"),
});
console.log("Reflection status:", result.status);
if (result.status === "accepted") console.log("Checked output:", JSON.stringify(result.output, null, 2));
else console.log("Reason:", result.reason);
console.log("Reported usage:", JSON.stringify(result.response?.usage ?? null, null, 2));
console.log("Reflection file:", resultFile);
if (result.status !== "accepted") process.exitCode = 1;
