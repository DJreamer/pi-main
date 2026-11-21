// Checks contamination rejection and frozen evidence change detection without model requests.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Check } from "typebox/value";
import { fileManifest, startSchema } from "./protocol.ts";

test("the wire boundary rejects hidden grader fields", () => {
	const clean = {
		type: "start",
		mode: "C",
		projectRoot: "project",
		runDir: "project/run",
		serviceId: "service",
		modelId: "deepseek-flash",
		prompt: "Independent task",
		systemPrompt: "Use the tools.",
		tools: [],
		maxTurns: 3,
		maxOutputTokens: 512,
		maxTotalOutputTokens: 1024,
		maxInputBytes: 10000,
		timeoutMs: 1000,
	};
	assert.equal(Check(startSchema, clean), true);
	for (const key of ["reference_solution", "judge_rubric", "fixtures", "audit_data", "scoring_components"]) {
		assert.equal(Check(startSchema, { ...clean, [key]: "hidden" }), false);
	}
});

test("the wire boundary accepts complete JSON Schema tool declarations", () => {
	const start = {
		type: "start",
		mode: "learn",
		projectRoot: "project",
		runDir: "project/run",
		serviceId: "service",
		modelId: "deepseek-flash",
		prompt: "Independent task",
		systemPrompt: "Use the tools.",
		tools: [
			{
				name: "get_release_notes",
				description: "Read release notes.",
				input_schema: {
					type: "object",
					properties: { project: { type: "string" } },
					required: ["project"],
					additionalProperties: false,
				},
			},
		],
		maxTurns: 3,
		maxOutputTokens: 512,
		maxTotalOutputTokens: 1024,
		maxInputBytes: 10000,
		timeoutMs: 1000,
	};
	assert.equal(Check(startSchema, start), true);
});

test("frozen evidence detects edits, additions and missing native sources", () => {
	const root = mkdtempSync(join(tmpdir(), "claw-eval-evidence-"));
	try {
		const source = join(root, "source.jsonl");
		writeFileSync(source, "original");
		const frozen = fileManifest(root);
		assert.deepEqual(fileManifest(root), frozen);
		writeFileSync(source, "edited");
		assert.notDeepEqual(fileManifest(root), frozen);
		writeFileSync(source, "original");
		writeFileSync(join(root, "unexpected.json"), "new observation");
		assert.notDeepEqual(fileManifest(root), frozen);
		rmSync(source);
		assert.notDeepEqual(fileManifest(root), frozen);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
