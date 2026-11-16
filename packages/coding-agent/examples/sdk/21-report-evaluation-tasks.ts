/**
 * Saves the fixed evaluation-task definitions for review without running tasks or model requests.
 * node packages/coding-agent/examples/sdk/21-report-evaluation-tasks.ts
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { reportEvaluationTasks } from "./report-evaluation-tasks.ts";

if (process.argv.length !== 2) throw new Error("This example takes no arguments.");

const snapshot = { version: 1, tasks: reportEvaluationTasks };
const directory = resolve(process.cwd(), ".artifacts/evolution-run-trace/report-export/evaluation-tasks");
mkdirSync(directory, { recursive: true });
const taskFile = join(directory, `${randomUUID()}.json`);
writeFileSync(taskFile, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
const restored: unknown = JSON.parse(readFileSync(taskFile, "utf8"));
assert.deepEqual(restored, snapshot);
console.table(
	reportEvaluationTasks.map((entry) => ({ id: entry.id, scenario: entry.scenario, month: entry.task.month })),
);
console.log("Task definitions:", taskFile);
