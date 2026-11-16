/**
 * Builds A/B/C backgrounds from a saved, accepted model reflection without making model requests.
 * node packages/coding-agent/examples/sdk/20-reflection-backgrounds.ts <reflection.json>
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildReportTaskBackgroundsFromReflectionFile, readReportTaskBackgrounds } from "./report-task-backgrounds.ts";
import { saveReflectionCandidate } from "./run-reflection-store.ts";

const reflectionFile = process.argv[2];
// Only a saved generation record is accepted; no new proposal text or model settings are supplied here.
if (!reflectionFile || process.argv.length !== 3) throw new Error("Pass one accepted reflection-record file.");

const backgrounds = buildReportTaskBackgroundsFromReflectionFile(reflectionFile);
const artifactDir = resolve(process.cwd(), ".artifacts/evolution-run-trace/report-export");
const saved = saveReflectionCandidate(join(artifactDir, "candidates"), backgrounds.reflection, backgrounds.source);
const directory = join(artifactDir, "backgrounds");
mkdirSync(directory, { recursive: true });
const backgroundFile = join(directory, `${randomUUID()}.json`);
writeFileSync(backgroundFile, `${JSON.stringify(backgrounds, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
assert.deepEqual(readReportTaskBackgrounds(backgroundFile), backgrounds);
console.log("Checked reflection:", backgrounds.reflection.status);
console.log(
	"Background characters:",
	JSON.stringify({
		A: backgrounds.backgrounds.A.length,
		B: backgrounds.backgrounds.B.length,
		C: backgrounds.backgrounds.C.length,
	}),
);
if (saved.status !== "skipped") console.log("Candidate file:", saved.filePath);
console.log("Background file:", backgroundFile);
