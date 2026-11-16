/** Checks candidate persistence, duplicate handling, and read-only source verification. */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { buildRunReflectionInput } from "../../examples/sdk/run-reflection-input.ts";
import {
	parseRunReflectionOutput,
	type RunReflectionCandidate,
	type RunReflectionOutput,
} from "../../examples/sdk/run-reflection-output.ts";
import {
	type ReflectionCandidateSource,
	readReflectionCandidate,
	saveReflectionCandidate,
} from "../../examples/sdk/run-reflection-store.ts";
import { createHarness, type Harness } from "./harness.ts";

interface StoreFixture {
	root: string;
	directory: string;
	source: ReflectionCandidateSource;
	output: RunReflectionCandidate;
}

describe("run reflection store", () => {
	const harnesses: Harness[] = [];
	const roots: string[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		for (const root of roots.splice(0)) {
			const target = resolve(root);
			// Recursive cleanup is confined to the temporary roots created by this fixture.
			if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("pi-reflection-store-")) {
				throw new Error("Refusing to remove an unexpected test directory.");
			}
			rmSync(target, { recursive: true, force: true });
		}
	});

	async function recordRecovery(): Promise<StoreFixture> {
		const root = mkdtempSync(join(tmpdir(), "pi-reflection-store-"));
		roots.push(root);
		const sessionManager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({
			tools: [],
			sessionManager,
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
			extensionFactories: [
				evolutionRunTrace,
				(pi) => {
					pi.registerTool({
						name: "echo",
						label: "Echo",
						description: "Return the supplied text",
						parameters: Type.Object({ text: Type.String() }),
						execute: async (_id, params) => ({ content: [{ type: "text", text: params.text }], details: {} }),
					});
				},
			],
		});
		harnesses.push(harness);
		const beforeRunEntryId = sessionManager.appendCustomEntry("fixture-start");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", {}, { id: "failed" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("echo", { text: "fixed" }, { id: "corrected" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Completed"),
		]);
		await harness.session.prompt("echo fixed and correct the missing argument");
		const summary = sessionManager
			.getBranch()
			.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-run");
		const sessionFile = sessionManager.getSessionFile();
		if (!summary || !sessionFile) throw new Error("Expected a persisted run.");
		const input = buildRunReflectionInput(sessionManager, beforeRunEntryId, summary.id);
		const output = parseRunReflectionOutput(
			JSON.stringify({
				status: "candidate",
				applicability: { toolName: "echo", condition: "The declaration requires text." },
				action: "Get text from the current task and include it in the echo call.",
				evidence: { failedCallId: "failed", correctedCallId: "corrected" },
			}),
			input,
		);
		if (output.status !== "candidate") throw new Error("Expected a candidate.");
		return {
			root,
			directory: join(root, "candidates"),
			source: { sessionId: sessionManager.getSessionId(), sessionFile, beforeRunEntryId },
			output,
		};
	}

	function save(fixture: StoreFixture, output: RunReflectionOutput = fixture.output) {
		const result = saveReflectionCandidate(fixture.directory, output, fixture.source);
		if (result.status === "skipped") throw new Error("Expected candidate storage.");
		return result;
	}

	it("saves a versioned record and reads it without changing its source", async () => {
		const fixture = await recordRecovery();
		const originalSession = readFileSync(fixture.source.sessionFile, "utf8");
		const saved = save(fixture);
		expect(saved.status).toBe("created");
		expect(basename(saved.filePath)).toMatch(/^[0-9a-f]{64}\.json$/);
		expect(saved.record).toMatchObject({ version: 1, source: fixture.source, candidate: fixture.output });
		expect(readReflectionCandidate(saved.filePath)).toEqual(saved.record);
		expect(readFileSync(fixture.source.sessionFile, "utf8")).toBe(originalSession);
	});

	it("skips none without creating a candidate directory", async () => {
		const fixture = await recordRecovery();
		const none: RunReflectionOutput = {
			status: "none",
			reason: "No proposed experience.",
			sourceSummaryEntryId: fixture.output.sourceSummaryEntryId,
		};
		expect(saveReflectionCandidate(fixture.directory, none, fixture.source)).toEqual({ status: "skipped" });
		expect(existsSync(fixture.directory)).toBe(false);
	});

	it("reuses equal content, ignores object key order, and keeps the first creation time", async () => {
		const fixture = await recordRecovery();
		const first = save(fixture);
		const original = { ...first.record, createdAt: "2020-01-01T00:00:00.000Z" };
		const originalText = `${JSON.stringify(original, null, 2)}\n`;
		writeFileSync(first.filePath, originalText);
		const reordered = {
			...fixture.output,
			applicability: {
				condition: fixture.output.applicability.condition,
				toolName: fixture.output.applicability.toolName,
			},
		};
		const second = save(fixture, reordered);
		expect(second.status).toBe("existing");
		expect(second.filePath).toBe(first.filePath);
		expect(second.record.createdAt).toBe(original.createdAt);
		expect(readFileSync(first.filePath, "utf8")).toBe(originalText);
		expect(readdirSync(fixture.directory)).toHaveLength(1);
	});

	it("reports conflicting content without overwriting the original", async () => {
		const fixture = await recordRecovery();
		const saved = save(fixture);
		const original = readFileSync(saved.filePath, "utf8");
		expect(() => save(fixture, { ...fixture.output, action: "Check required parameters before the call." })).toThrow(
			"A different candidate or source is already stored for this run.",
		);
		expect(readFileSync(saved.filePath, "utf8")).toBe(original);
	});

	it("keeps equal advice from different sessions as separate source records", async () => {
		const first = await recordRecovery();
		const second = await recordRecovery();
		const firstSaved = save(first);
		const secondSaved = save({ ...second, directory: first.directory });
		expect(firstSaved.record.candidate.action).toBe(secondSaved.record.candidate.action);
		expect(firstSaved.filePath).not.toBe(secondSaved.filePath);
		expect(readdirSync(first.directory)).toHaveLength(2);
	});

	it("rejects a mismatched source session before writing", async () => {
		const fixture = await recordRecovery();
		expect(() =>
			saveReflectionCandidate(fixture.directory, fixture.output, { ...fixture.source, sessionId: "wrong-session" }),
		).toThrow("The source session ID does not match the stored source.");
		expect(existsSync(fixture.directory)).toBe(false);
	});

	it("rejects a boundary outside the selected run before writing", async () => {
		const fixture = await recordRecovery();
		expect(() =>
			saveReflectionCandidate(fixture.directory, fixture.output, {
				...fixture.source,
				beforeRunEntryId: "outside-this-branch",
			}),
		).toThrow("The run boundary is not on the selected summary's session branch.");
		expect(existsSync(fixture.directory)).toBe(false);
	});

	it("rejects malformed stored JSON", async () => {
		const fixture = await recordRecovery();
		const saved = save(fixture);
		writeFileSync(saved.filePath, "{");
		expect(() => readReflectionCandidate(saved.filePath)).toThrow(SyntaxError);
	});

	it("rejects unsupported stored versions", async () => {
		const fixture = await recordRecovery();
		const saved = save(fixture);
		writeFileSync(saved.filePath, JSON.stringify({ ...saved.record, version: 2 }));
		expect(() => readReflectionCandidate(saved.filePath)).toThrow(
			"Stored candidate must match the version 1 envelope schema.",
		);
	});

	it("rechecks evidence rather than trusting stored candidate text", async () => {
		const fixture = await recordRecovery();
		const saved = save(fixture);
		writeFileSync(
			saved.filePath,
			JSON.stringify({
				...saved.record,
				candidate: {
					...saved.record.candidate,
					evidence: { failedCallId: "forged", correctedCallId: "corrected" },
				},
			}),
		);
		expect(() => readReflectionCandidate(saved.filePath)).toThrow(
			"Evidence must identify exactly one failed call and one corrected call in this run.",
		);
	});

	it("rejects a stored candidate promoted without validation", async () => {
		const fixture = await recordRecovery();
		const saved = save(fixture);
		writeFileSync(
			saved.filePath,
			JSON.stringify({ ...saved.record, candidate: { ...saved.record.candidate, status: "verified" } }),
		);
		expect(() => readReflectionCandidate(saved.filePath)).toThrow(
			"Reflection output must match the candidate/none schema.",
		);
	});

	it("reports a missing source without recreating the source file", async () => {
		const fixture = await recordRecovery();
		const saved = save(fixture);
		unlinkSync(fixture.source.sessionFile);
		expect(() => readReflectionCandidate(saved.filePath)).toThrow();
		expect(existsSync(fixture.source.sessionFile)).toBe(false);
	});

	it("reports an empty source without initializing it", async () => {
		const fixture = await recordRecovery();
		const saved = save(fixture);
		writeFileSync(fixture.source.sessionFile, "");
		expect(() => readReflectionCandidate(saved.filePath)).toThrow(
			"The source session ID does not match the stored source.",
		);
		expect(readFileSync(fixture.source.sessionFile, "utf8")).toBe("");
	});

	it("reads and verifies the record in a fresh Node process", async () => {
		const fixture = await recordRecovery();
		const saved = save(fixture);
		const scriptPath = fileURLToPath(new URL("./fixtures/read-reflection-candidate.ts", import.meta.url));
		const stdout = execFileSync(process.execPath, [scriptPath, saved.filePath], {
			cwd: fixture.root,
			encoding: "utf8",
			timeout: 30000,
		});
		const restored: unknown = JSON.parse(stdout);
		expect(restored).toEqual(saved.record);
	});
});
