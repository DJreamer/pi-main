/** Checks scoped keyword retrieval, source failures, conservative conflicts, and whole-candidate context budgets. */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evolutionFactRetrievalBudget, retrieveEvolutionFacts } from "../../../../.pi/lib/evolution/fact-retriever.ts";
import { listEvolutionFacts, saveEvolutionFact } from "../../../../.pi/lib/evolution/fact-store.ts";
import { createEvolutionFactProject, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";

describe("evolution fact retriever", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];

	afterEach(() => {
		while (projects.length > 0) projects.pop()?.cleanup();
	});

	async function fixture() {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const source = await project.createSource();
		const run = await runEvolutionFactTask(source, "read export limits");
		return {
			project,
			source,
			run,
			options: { scope: project.scope, query: "export batch size", toolNames: ["start_export"] },
		};
	}

	it("retrieves a source-checked concrete value with its candidate status and leaves original files unchanged", async () => {
		const f = await fixture();
		const saved = saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const bytes = readFileSync(saved.filePath, "utf8");
		const result = retrieveEvolutionFacts(f.options);
		expect(result.selected).toHaveLength(1);
		expect(result.selected[0]).toMatchObject({ record: saved.record, recordIds: [saved.record.id] });
		expect(result.content).toContain('"value":200');
		expect(result.content).toContain('"status":"candidate"');
		expect(result.content).toContain('"effectiveness":"unmeasured"');
		expect(result.content).toContain(saved.record.source.sourceSummaryEntryId);
		expect(result.content).toContain("当前用户要求、当前工具声明和最新工具返回优先");
		expect(result.content).not.toContain(f.run.source.sessionFile);
		expect(result.issues).toEqual([]);
		expect(readFileSync(saved.filePath, "utf8")).toBe(bytes);
	});

	it.each(["providerId", "serviceId", "interfaceVersion"] as const)(
		"never retrieves observations across a different %s",
		async (field) => {
			const f = await fixture();
			saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
			const result = retrieveEvolutionFacts({
				...f.options,
				scope: { ...f.project.scope, [field]: `${f.project.scope[field]}-other` },
			});
			expect(result.selected).toEqual([]);
			expect(result.content).toBe("");
		},
	);

	it("does not read facts from another project root", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const other = await createEvolutionFactProject();
		projects.push(other);
		expect(
			retrieveEvolutionFacts({ ...f.options, scope: { ...f.project.scope, projectRoot: other.root } }).selected,
		).toEqual([]);
	});

	it("treats a missing library as empty without creating a directory", async () => {
		const f = await fixture();
		expect(retrieveEvolutionFacts(f.options)).toMatchObject({ selected: [], examinedRecords: 0, content: "" });
		expect(existsSync(join(f.project.root, ".pi", "evolution"))).toBe(false);
	});

	it("does not make unrelated facts eligible merely because their tool is active", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		expect(retrieveEvolutionFacts({ ...f.options, query: "draw a watercolor portrait" }).content).toBe("");
	});

	it("ignores blank queries, common words, and bare numbers", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		for (const query of [" ", "the this please 当前 服务 200"]) {
			expect(retrieveEvolutionFacts({ ...f.options, query })).toMatchObject({
				selected: [],
				examinedRecords: 0,
				content: "",
			});
		}
	});

	it("segments Chinese task wording and camel-case parameter names", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		expect(retrieveEvolutionFacts({ ...f.options, query: "导出报表" }).selected[0].matchedTerms).toContain("导出");
		expect(retrieveEvolutionFacts({ ...f.options, query: "batchSize" }).selected[0].matchedTerms).toEqual([
			"batch",
			"size",
		]);
	});

	it("uses available tools to rank otherwise equally matched keys", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, { ...f.run.fact, key: "inspect_report.batchSize" }, f.run.source);
		const active = saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const result = retrieveEvolutionFacts({ ...f.options, query: "batch size" });
		expect(result.selected).toHaveLength(2);
		expect(result.selected[0].record.id).toBe(active.record.id);
		expect(result.selected[0].score).toBeGreaterThan(result.selected[1].score);
	});

	it("collapses identical content from independent sources without counting repetition as greater confidence", async () => {
		const f = await fixture();
		const second = await runEvolutionFactTask(f.source, "read limits again");
		const first = saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const initialScore = retrieveEvolutionFacts(f.options).selected[0].score;
		const other = saveEvolutionFact(f.project.scope, second.fact, second.source);
		const result = retrieveEvolutionFacts(f.options);
		expect(result.selected).toHaveLength(1);
		expect(result.selected[0].recordIds).toEqual([first.record.id, other.record.id].sort());
		expect(result.selected[0].score).toBe(initialScore);
		expect(listEvolutionFacts(f.project.scope)).toHaveLength(2);
	});

	it.each(["value", "statement", "beforeAction"] as const)(
		"suppresses the entire same-key group when candidate %s differs",
		async (field) => {
			const f = await fixture();
			const second = await runEvolutionFactTask(f.source, "another source");
			saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
			// A matching citation alone does not prove the model's value or interpretation is correct.
			const different =
				field === "value"
					? { ...second.fact, value: 100 }
					: { ...second.fact, [field]: "Different interpretation." };
			saveEvolutionFact(f.project.scope, different, second.source);
			const result = retrieveEvolutionFacts(f.options);
			expect(result.selected).toEqual([]);
			expect(result.content).toBe("");
			expect(result.issues).toMatchObject([{ kind: "ambiguous", key: f.run.fact.key }]);
		},
	);

	it("skips an invalid record while still returning another valid fact", async () => {
		const f = await fixture();
		const invalid = saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const valid = saveEvolutionFact(
			f.project.scope,
			{ ...f.run.fact, key: "start_export.batchSize.alternate" },
			f.run.source,
		);
		writeFileSync(invalid.filePath, JSON.stringify({ ...invalid.record, version: 2 }));
		const result = retrieveEvolutionFacts(f.options);
		expect(result.selected.map((hit) => hit.record.id)).toEqual([valid.record.id]);
		expect(result.issues).toMatchObject([{ kind: "unavailable", id: invalid.record.id }]);
	});

	it("skips observations whose selected source window has changed", async () => {
		const f = await fixture();
		const saved = saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const original = readFileSync(f.run.source.sessionFile, "utf8");
		writeFileSync(f.run.source.sessionFile, original.replace("read export limits", "changed source prompt"));
		const result = retrieveEvolutionFacts(f.options);
		expect(result.selected).toEqual([]);
		expect(result.issues).toMatchObject([{ kind: "unavailable", id: saved.record.id }]);
	});

	it("skips a whole oversized candidate without truncating its quote or preventing a smaller match", async () => {
		const f = await fixture();
		const oversized = saveEvolutionFact(
			f.project.scope,
			{ ...f.run.fact, key: "start_export.batchSize.large", statement: "export ".repeat(1500) },
			f.run.source,
		);
		const small = saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const result = retrieveEvolutionFacts(f.options);
		expect(result.selected.map((hit) => hit.record.id)).toEqual([small.record.id]);
		expect(result.content.length).toBeLessThanOrEqual(evolutionFactRetrievalBudget.maxContextChars);
		expect(result.issues).toContainEqual({ kind: "budget", id: oversized.record.id });
	});

	it("selects at most three keys in a stable order within the complete-message budget", async () => {
		const f = await fixture();
		for (let index = 0; index < 5; index++)
			saveEvolutionFact(
				f.project.scope,
				{ ...f.run.fact, key: `start_export.batchSize.limit${index}` },
				f.run.source,
			);
		const first = retrieveEvolutionFacts(f.options);
		const second = retrieveEvolutionFacts(f.options);
		expect(first.selected).toHaveLength(3);
		expect(first.content.length).toBeLessThanOrEqual(evolutionFactRetrievalBudget.maxContextChars);
		expect(second).toEqual(first);
	});
});
