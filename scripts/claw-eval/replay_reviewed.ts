/** Read-only Flash diagnostics on retained native evidence, with one isolated ledger per manual invocation. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { evolutionFactScopeSchema, readEvolutionFactRun } from "../../.pi/lib/evolution/fact-store.ts";
import { critiqueContext, critiqueSchema, critiqueTool, decisionValue } from "../../.pi/lib/evolution-v2/decisions.ts";
import { buildEvidenceCatalog, resolveEvidence } from "../../.pi/lib/evolution-v2/evidence.ts";
import { renderRecall } from "../../.pi/lib/evolution-v2/recall.ts";
import { managementSchemas } from "../../.pi/lib/evolution-v2/review.ts";
import { captureLibrary, scopeDirectory } from "../../.pi/lib/evolution-v2/store.ts";
import { TaskWorkflow } from "../../.pi/lib/evolution-v2/task-workflow.ts";
import { recallBudget } from "../../.pi/lib/evolution-v2/types.ts";
import { fileManifest } from "./protocol.ts";

const mode = process.argv[2];
assert.ok(mode === "critique" || mode === "skill", "Choose critique or skill.");
const baseline = resolve(".artifacts/claw-eval/runs/desktop-v2-bm25-ten-20261118-01-http/projects");
const project = join(baseline, mode === "critique" ? "T020_inventory_check" : "T010_contact_lookup");
const manifest: unknown = JSON.parse(readFileSync(join(project, "snapshot/manifest.json"), "utf8"));
assert.ok(
	Check(
		Type.Object({
			scope: evolutionFactScopeSchema,
			sourceRoot: Type.String(),
			memory: Type.Record(Type.String(), Type.String()),
			sources: Type.Record(Type.String(), Type.String()),
		}),
		manifest,
	),
);
const root = join(project, ".pi/evolution-v2");
const before = {
	memory: fileManifest(root),
	sources: fileManifest(manifest.sourceRoot),
};
for (const part of ["memory", "sources"] as const)
	for (const [path, hash] of Object.entries(manifest[part]))
		assert.equal(before[part][path], hash, "A historically recorded file changed.");
const snapshot = captureLibrary(manifest.scope);
assert.deepEqual(snapshot.issues, []);
const skills = snapshot.items.filter(({ record }) => record.body.kind === "skill");
assert.equal(skills.length, 1, "The fixed historical case must contain its single retained skill.");
const skill = skills[0].record;
assert.ok(skill.body.kind === "skill");
const catalog = buildEvidenceCatalog(manifest.scope, skill.evidence[0].source);
const prompt = catalog.entries.find(({ evidence }) => evidence.role === "user")!.evidence.quote;
const repoOutput = resolve(process.argv[3] ?? ".artifacts/claw-eval/replays");
mkdirSync(repoOutput, { recursive: true });
const output = mkdtempSync(join(repoOutput, `${mode}-`));
console.log("诊断记录", output);
function log(event: string, data: unknown) {
	appendFileSync(join(output, "events.jsonl"), `${JSON.stringify({ event, at: Date.now(), data })}\n`);
}
const runtime = await ModelRuntime.create({
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
const model = runtime.getModel("deepseek", "deepseek-flash");
assert.ok(model && model.baseUrl === "https://api.deepseek.com");
const flash = model;
let requests = 0;
async function request(phase: string, context: Context, verify?: (payload: unknown) => void) {
	assert.ok(++requests <= (mode === "critique" ? 1 : 3));
	const response = await runtime.completeSimple(flash, context, {
		maxRetries: 0,
		maxTokens: phase === "critique" ? 4096 : 2048,
		temperature: 0,
		timeoutMs: 90000,
		onPayload: (payload) => {
			assert.ok(Check(Type.Object({ model: Type.Literal("deepseek-flash") }), payload));
			const body = { ...payload, thinking: { type: "disabled" } };
			verify?.(body);
			log("request", { phase, payload: body, usage: "pending" });
			return body;
		},
	});
	const complete = response.stopReason !== "aborted" && response.stopReason !== "error";
	const usageKnown = complete && response.usage.totalTokens > 0;
	log("response", {
		phase,
		response,
		usageStatus: usageKnown ? "reported" : "unknown",
		estimatedUsd: usageKnown ? response.usage.cost.total : null,
	});
	assert.ok(complete, response.errorMessage ?? "Flash request did not finish.");
	assert.ok(usageKnown, "Missing provider usage. The diagnostic stopped.");
	return response;
}
try {
	log("input", {
		mode,
		scope: manifest.scope,
		source: catalog.source,
		sourceDigest: catalog.sourceDigest,
		version: skill.id,
		model: flash.id,
		price: flash.cost,
	});
	if (mode === "critique") {
		const reviewDir = `${relative(root, join(scopeDirectory(manifest.scope), "reviews")).replaceAll("\\", "/")}/`;
		const paths = Object.keys(manifest.memory).filter((key) => key.startsWith(reviewDir));
		assert.equal(paths.length, 1);
		const bytes = readFileSync(join(root, paths[0]));
		assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.memory[paths[0]]);
		const review: unknown = JSON.parse(bytes.toString("utf8"));
		assert.ok(
			Check(
				Type.Object({
					operations: Type.Array(
						Type.Object({
							name: Type.String(),
							ok: Type.Boolean(),
							arguments: Type.Unknown(),
						}),
					),
				}),
				review,
			),
		);
		const op = review.operations.find((entry) => entry.name === "evolution_skill_manage" && entry.ok);
		assert.ok(
			op &&
				Check(managementSchemas.evolution_skill_manage, op.arguments) &&
				op.arguments.draft.key === skill.body.key,
		);
		const reply = await request(mode, critiqueContext(catalog, op.arguments.draft, null));
		const verdict = decisionValue(reply, critiqueTool, critiqueSchema);
		resolveEvidence(catalog, verdict.evidenceRefs);
		log("verdict", verdict);
		console.log(verdict.verdict, verdict.reason);
	} else {
		const reader = {
			scope: manifest.scope,
			snapshot,
			toolNames: skill.body.toolNames,
			budget: recallBudget,
			audit: () => {},
			selectBeforeRead: true,
		};
		const candidates = await renderRecall(reader, prompt);
		const task = new TaskWorkflow(prompt, null, request, log);
		await task.select(candidates, reader);
		const timestamp = Date.now();
		await request(
			"delivery",
			{
				messages: [
					{
						role: "system",
						timestamp,
						content: "只读诊断。简述展示的经验是否适用，允许跳过。",
					},
					{
						role: "user",
						timestamp,
						content: [prompt, task.frame].filter(Boolean).join("\n"),
					},
				],
			},
			(payload) => task.verifyPayload(payload),
		);
		const recorded = readEvolutionFactRun(manifest.scope, catalog.source).entries;
		await task.inspect(recorded);
		task.finish(recorded);
	}
} catch (error) {
	log("failed", {
		reason: error instanceof Error ? error.message : String(error),
	});
	throw error;
} finally {
	assert.deepEqual(fileManifest(root), before.memory);
	assert.deepEqual(fileManifest(manifest.sourceRoot), before.sources);
	writeFileSync(join(output, "retained-inputs.json"), JSON.stringify(before, null, 2));
}
