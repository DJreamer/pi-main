/** Checks scoped fact observations, original tool evidence, and atomic publication using the faux provider. */

import { execFile } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import {
	type EvolutionFact,
	type EvolutionFactScope,
	type EvolutionFactSource,
	listEvolutionFacts,
	readEvolutionFact,
	readEvolutionFactRun,
	saveEvolutionFact,
} from "../../../../.pi/lib/evolution/fact-store.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("evolution fact store", () => {
	const roots: string[] = [];
	const harnesses: Harness[] = [];
	const runNode = promisify(execFile);

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		for (const root of roots.splice(0)) {
			const target = resolve(root);
			// Recursive cleanup removes only roots this suite created under the system temp directory.
			if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("pi-evolution-facts-")) {
				throw new Error("Refusing to remove an unexpected test directory.");
			}
			rmSync(target, { recursive: true, force: true });
		}
	});

	async function fixture(projectRoot?: string) {
		const root = projectRoot ?? mkdtempSync(join(tmpdir(), "pi-evolution-facts-"));
		if (projectRoot === undefined) roots.push(root);
		const sessionManager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({
			tools: [],
			sessionManager,
			settings: { retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" },
			extensionFactories: [
				evolutionRunTrace,
				(pi) =>
					pi.registerTool({
						name: "get_export_limits",
						label: "Get export limits",
						description: "Read the current report service's limits.",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: '{"maxBatchSize":200}' }], details: {} }),
					}),
			],
		});
		harnesses.push(harness);
		const beforeRunEntryId = sessionManager.appendCustomEntry("fact-source-start");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("get_export_limits", {}, { id: "limits-call" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("The service reports a batch limit of 200."),
		]);
		await harness.session.prompt("Read this report service's export limits.");
		const summary = sessionManager
			.getEntries()
			.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-run");
		const result = sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
		const sessionFile = sessionManager.getSessionFile();
		if (!summary || !result || !sessionFile) throw new Error("Expected a persisted source run.");
		const source: EvolutionFactSource = {
			sessionId: sessionManager.getSessionId(),
			sessionFile,
			beforeRunEntryId,
			sourceSummaryEntryId: summary.id,
		};
		const scope: EvolutionFactScope = {
			projectRoot: root,
			providerId: "local-tools",
			serviceId: "report-service",
			interfaceVersion: "v1",
		};
		const fact: EvolutionFact = {
			key: "start_export.batchSize.maximum",
			value: 200,
			statement: "The current report service reports a maximum batch size of 200.",
			beforeAction: "Use batchSize=200 when creating exports for this service.",
			evidence: [
				{
					entryId: result.id,
					toolCallId: "limits-call",
					toolName: "get_export_limits",
					quote: '"maxBatchSize":200',
				},
			],
		};
		return { root, source, scope, fact, sessionManager, harness };
	}

	it("persists a concrete scoped value from a successful tool result and keeps effectiveness unmeasured", async () => {
		const f = await fixture();
		const original = readFileSync(f.source.sessionFile, "utf8");
		const saved = saveEvolutionFact(f.scope, f.fact, f.source);
		expect(saved).toMatchObject({
			status: "created",
			record: { version: 1, status: "candidate", effectiveness: "unmeasured", fact: f.fact },
		});
		expect(saved.record.scope.projectRoot).toBe(realpathSync.native(f.root));
		expect(saved.record.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
		expect(saved.filePath).toContain(join(".pi", "evolution", "facts"));
		expect(readEvolutionFact(f.scope, saved.record.id)).toEqual(saved.record);
		expect(listEvolutionFacts(f.scope)).toEqual([saved.record]);
		expect(readFileSync(f.source.sessionFile, "utf8")).toBe(original);
	});

	it("treats an absent scope as empty without creating files", async () => {
		const f = await fixture();
		expect(listEvolutionFacts(f.scope)).toEqual([]);
		expect(existsSync(join(f.root, ".pi", "evolution"))).toBe(false);
	});

	it("reuses equal observations and preserves the first creation time", async () => {
		const f = await fixture();
		const first = saveEvolutionFact(f.scope, f.fact, f.source);
		const original = { ...first.record, createdAt: "2020-01-01T00:00:00.000Z" };
		writeFileSync(first.filePath, JSON.stringify(original));
		const again = saveEvolutionFact({ ...f.scope, projectRoot: join(f.root, ".") }, { ...f.fact }, f.source);
		expect(again).toMatchObject({ status: "existing", filePath: first.filePath, record: original });
		expect(readdirSync(dirname(first.filePath))).toEqual([`${first.record.id}.json`]);
	});

	it("rejects conflicting content from the same source without overwriting it", async () => {
		const f = await fixture();
		const saved = saveEvolutionFact(f.scope, f.fact, f.source);
		const bytes = readFileSync(saved.filePath, "utf8");
		expect(() =>
			saveEvolutionFact(
				f.scope,
				{ ...f.fact, beforeAction: "Read current limits before creating an export." },
				f.source,
			),
		).toThrow("A different fact or source is already stored");
		expect(readFileSync(saved.filePath, "utf8")).toBe(bytes);
		expect(readdirSync(dirname(saved.filePath))).toHaveLength(1);
	});

	it.each(["providerId", "serviceId", "interfaceVersion"] as const)("isolates observations by %s", async (field) => {
		const f = await fixture();
		const first = saveEvolutionFact(f.scope, f.fact, f.source);
		const otherScope = { ...f.scope, [field]: `${f.scope[field]}-other` };
		expect(listEvolutionFacts(otherScope)).toEqual([]);
		expect(() => readEvolutionFact(otherScope, first.record.id)).toThrow();
		const second = saveEvolutionFact(otherScope, f.fact, f.source);
		expect(second.record.id).not.toBe(first.record.id);
		expect(listEvolutionFacts(f.scope)).toEqual([first.record]);
		expect(listEvolutionFacts(otherScope)).toEqual([second.record]);
	});

	it("rejects evidence from a different project even when its session file is readable", async () => {
		const f = await fixture();
		const otherProject = join(f.root, "another-project");
		mkdirSync(otherProject);
		const scope = { ...f.scope, projectRoot: otherProject };
		const sessionFile = join(otherProject, basename(f.source.sessionFile));
		writeFileSync(sessionFile, readFileSync(f.source.sessionFile));
		expect(() => saveEvolutionFact(scope, f.fact, { ...f.source, sessionFile })).toThrow(
			"must belong to the scoped project",
		);
		expect(existsSync(join(otherProject, ".pi", "evolution"))).toBe(false);
	});

	it("uses the session header's project when the source file is stored elsewhere", async () => {
		const f = await fixture();
		const externalDirectory = mkdtempSync(join(tmpdir(), "pi-evolution-facts-"));
		roots.push(externalDirectory);
		const sessionFile = join(externalDirectory, basename(f.source.sessionFile));
		writeFileSync(sessionFile, readFileSync(f.source.sessionFile));
		const saved = saveEvolutionFact(f.scope, f.fact, { ...f.source, sessionFile });
		expect(readEvolutionFact(f.scope, saved.record.id)).toEqual(saved.record);
	});

	it("keeps the same fact from separate sessions as distinct observations", async () => {
		const first = await fixture();
		const second = await fixture(first.root);
		const a = saveEvolutionFact(first.scope, first.fact, first.source);
		const b = saveEvolutionFact(first.scope, second.fact, second.source);
		expect(a.record.id).not.toBe(b.record.id);
		expect(listEvolutionFacts(first.scope)).toHaveLength(2);
	});

	it.each(["extra-fields", "blank-key", "empty-evidence", "object-value"])(
		"rejects %s at the proposal boundary",
		async (invalid) => {
			const f = await fixture();
			const proposal: unknown =
				invalid === "extra-fields"
					? { ...f.fact, effectiveness: "verified" }
					: invalid === "blank-key"
						? { ...f.fact, key: " " }
						: invalid === "empty-evidence"
							? { ...f.fact, evidence: [] }
							: { ...f.fact, value: { maximum: 200 } };
			expect(() => saveEvolutionFact(f.scope, proposal, f.source)).toThrow("must match the observation schema");
			expect(existsSync(join(f.root, ".pi", "evolution"))).toBe(false);
		},
	);

	it.each(["entryId", "toolCallId", "toolName", "quote"] as const)(
		"rejects forged evidence %s before writing",
		async (field) => {
			const f = await fixture();
			const fact = { ...f.fact, evidence: [{ ...f.fact.evidence[0], [field]: "forged" }] };
			expect(() => saveEvolutionFact(f.scope, fact, f.source)).toThrow();
			expect(existsSync(join(f.root, ".pi", "evolution"))).toBe(false);
		},
	);

	it.each(["sessionId", "beforeRunEntryId", "sourceSummaryEntryId"] as const)(
		"rejects an unrelated source %s",
		async (field) => {
			const f = await fixture();
			expect(() => saveEvolutionFact(f.scope, f.fact, { ...f.source, [field]: "unrelated" })).toThrow();
		},
	);

	it("allows later source appends but detects changes to the selected run", async () => {
		const f = await fixture();
		const saved = saveEvolutionFact(f.scope, f.fact, f.source);
		f.sessionManager.appendCustomEntry("later-entry", { unrelated: true });
		expect(readEvolutionFact(f.scope, saved.record.id)).toEqual(saved.record);
		const text = readFileSync(f.source.sessionFile, "utf8");
		writeFileSync(
			f.source.sessionFile,
			text.replace("Read this report service's export limits.", "Changed source task."),
		);
		expect(() => readEvolutionFact(f.scope, saved.record.id)).toThrow("source run changed");
	});

	it("checks the extraction snapshot before publishing even if its quote is still present", async () => {
		const f = await fixture();
		const run = readEvolutionFactRun(f.scope, f.source);
		const original = readFileSync(f.source.sessionFile, "utf8");
		writeFileSync(
			f.source.sessionFile,
			original.replace("Read this report service's export limits.", "A changed source task."),
		);
		expect(() => saveEvolutionFact(f.scope, f.fact, f.source, run.sourceDigest)).toThrow(
			"source run changed during fact extraction",
		);
		expect(existsSync(join(f.root, ".pi", "evolution", "facts"))).toBe(false);
	});

	it.each(["version", "status", "scope", "sourceDigest"])("rejects changed stored %s", async (field) => {
		const f = await fixture();
		const saved = saveEvolutionFact(f.scope, f.fact, f.source);
		const changed =
			field === "version"
				? { ...saved.record, version: 2 }
				: field === "status"
					? { ...saved.record, status: "verified" }
					: field === "scope"
						? { ...saved.record, scope: { ...saved.record.scope, serviceId: "other-service" } }
						: { ...saved.record, sourceDigest: "0".repeat(64) };
		writeFileSync(saved.filePath, JSON.stringify(changed));
		expect(() => readEvolutionFact(f.scope, saved.record.id)).toThrow();
	});

	it("rejects path-shaped observation IDs", async () => {
		const f = await fixture();
		expect(() => readEvolutionFact(f.scope, "../../outside")).toThrow("SHA-256 observation ID");
	});

	it("publishes one complete observation across two simultaneous Node processes", async () => {
		const f = await fixture();
		const input = join(f.root, "save-input.json");
		writeFileSync(input, JSON.stringify({ scope: f.scope, fact: f.fact, source: f.source }));
		const script = fileURLToPath(new URL("./fixtures/save-evolution-fact.ts", import.meta.url));
		const outputs = await Promise.all([
			runNode(process.execPath, [script, input], { timeout: 30_000 }),
			runNode(process.execPath, [script, input], { timeout: 30_000 }),
		]);
		const resultSchema = Type.Object({
			status: Type.Union([Type.Literal("created"), Type.Literal("existing")]),
			filePath: Type.String(),
		});
		const results = outputs.map(({ stdout }) => {
			const decoded: unknown = JSON.parse(stdout);
			// Process output boundary: consume only the fields asserted by this concurrency test.
			if (!Check(resultSchema, decoded)) throw new Error("Invalid child-process output.");
			return decoded;
		});
		expect(results.map((r) => r.status).sort()).toEqual(["created", "existing"]);
		expect(results[0].filePath).toBe(results[1].filePath);
		expect(listEvolutionFacts(f.scope)).toHaveLength(1);
		expect(readdirSync(dirname(results[0].filePath))).toHaveLength(1);
	}, 40_000);
});
