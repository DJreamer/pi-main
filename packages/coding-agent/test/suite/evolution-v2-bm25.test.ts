/** Exercises native-source BM25 scoring, fusion and frozen Pi recall using harness/faux and controlled HTTP only. */
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { terms } from "../../../../.pi/lib/evolution/fact-retriever.ts";
import {
	bm25SettingsSchema,
	bm25TermCounts,
	defaultBm25Settings,
	rankBm25Records,
} from "../../../../.pi/lib/evolution-v2/bm25.ts";
import { createEmbeddingRuntime, embeddingProfileHash } from "../../../../.pi/lib/evolution-v2/embedding-client.ts";
import { defaultHybridSettings } from "../../../../.pi/lib/evolution-v2/embedding-types.ts";
import { buildEvidenceCatalog, resolveEvidence } from "../../../../.pi/lib/evolution-v2/evidence.ts";
import { rankBm25Experiences, rankHybridRecords } from "../../../../.pi/lib/evolution-v2/hybrid-retrieval.ts";
import { executeRead, renderRecall } from "../../../../.pi/lib/evolution-v2/recall.ts";
import { createEvolutionV2Session } from "../../../../.pi/lib/evolution-v2/session.ts";
import { captureLibrary, saveExperience } from "../../../../.pi/lib/evolution-v2/store.ts";
import type { ExperienceBody } from "../../../../.pi/lib/evolution-v2/types.ts";
import { recallBudget } from "../../../../.pi/lib/evolution-v2/types.ts";
import {
	prepareVectorIndex,
	readVectorIndex,
	retrievalSettingsHash,
} from "../../../../.pi/lib/evolution-v2/vector-index.ts";
import { createEvolutionFactProject, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";
import { getMessageText } from "./harness.ts";

describe("BM25 lexical scores in V2 hybrid retrieval", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
	afterEach(() => {
		while (projects.length) projects.pop()?.cleanup();
	});
	async function fixture(prompt = "读取当前限制。") {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const source = await project.createSource();
		const run = await runEvolutionFactTask(source, prompt);
		const catalog = buildEvidenceCatalog(project.scope, run.source);
		const evidence = resolveEvidence(catalog, [
			catalog.entries.find((entry) => entry.evidence.role === "tool")!.label,
		]);
		const save = (body: ExperienceBody) =>
			saveExperience({ scope: project.scope, body, evidence, baseVersion: null }).record;
		const memory = (key: string, content: string) => save({ kind: "memory", key, target: "memory", content });
		return { project, save, memory, catalog };
	}
	it.each([
		{
			text: "Ａ A a １２３ 123 王 的 当前 任务 工具 please",
			expected: [
				["a", 3],
				["123", 2],
				["王", 1],
				["的", 1],
				["当前", 1],
				["任务", 1],
				["工具", 1],
				["please", 1],
			],
		},
		{ text: "getContact GETCONTACT", expected: [["getcontact", 2]] },
		{
			text: "GET_CONTACT contacts.lookup",
			expected: [
				["get_contact", 1],
				["contacts.lookup", 1],
			],
		},
		{
			text: "+ = ∑",
			expected: [
				["+", 1],
				["=", 1],
				["∑", 1],
			],
		},
		{ text: " \t\n！？ ,.-:;()[]{}", expected: [] },
		{ text: "", expected: [] },
	])("only removes whitespace and standalone punctuation from $text", ({ text, expected }) => {
		const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
		const analyzed = bm25TermCounts(text, segmenter);
		expect([...analyzed.frequencies]).toEqual(expected);
		expect(analyzed.length).toBe([...analyzed.frequencies.values()].reduce((a, b) => a + b, 0));
	});
	it("keeps V1 filtering separate and rejects its former BM25 analyzer configuration", () => {
		const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
		expect(terms("A 123 的 please", segmenter).size).toBe(0);
		expect([...bm25TermCounts("A 123 的 please", segmenter).frequencies.keys()]).toEqual([
			"a",
			"123",
			"的",
			"please",
		]);
		const settings = defaultBm25Settings();
		expect(settings.analyzer).toBe("pi-terms-v2");
		expect(Check(bm25SettingsSchema, { ...settings, analyzer: "pi-terms-v1" })).toBe(false);
	});
	it("matches numeric, single-character and former stopword queries using the document analyzer", async () => {
		const f = await fixture();
		const first = f.memory("a", "401 王 please");
		const second = f.memory("b", "404 李 other");
		const records = [first, second];
		const settings = defaultBm25Settings();
		const ranked = rankBm25Records("４０１ 王 PLEASE", records, settings);
		expect(ranked[0].id).toBe(first.id);
		expect(ranked[0].explanation.matches.map((match) => match.term)).toEqual(["401", "王", "please"]);
		expect(ranked[0].explanation.documentLength).toBe(4);
		expect(ranked[1].score).toBe(0);
		expect(rankBm25Records("401 401 王", records, settings)).toEqual(rankBm25Records("401 王", records, settings));
	});
	it("matches an independently calculated positive-IDF BM25 score and ignores query repetitions", async () => {
		const f = await fixture();
		const first = f.memory("doc-one", "rare rare common");
		const second = f.memory("doc-two", "common common common");
		const third = f.memory("doc-three", "common");
		const records = [first, second, third];
		const result = rankBm25Records("rare", records, defaultBm25Settings());
		// Corpus lengths 5,5,3; N=3, df(rare)=1, tf=2. The saturation factor simplifies to 286/217.
		expect(result[0].id).toBe(first.id);
		expect(result[0].score).toBeCloseTo((Math.log(8 / 3) * 286) / 217, 12);
		expect(result[0].explanation).toMatchObject({
			documentCount: 3,
			averageDocumentLength: 13 / 3,
			documentLength: 5,
			matches: [{ term: "rare", frequency: 2, documentFrequency: 1 }],
		});
		expect(rankBm25Records("rare rare", records, defaultBm25Settings())).toEqual(result);
		expect(result.slice(1).every((hit) => hit.score === 0 && hit.explanation.matches.length === 0)).toBe(true);
		const common = rankBm25Records("common", records, defaultBm25Settings());
		expect(result[0].explanation.matches[0].idf).toBeGreaterThan(common[0].explanation.matches[0].idf);
	});
	it("saturates TF rather than increasing a term score linearly", async () => {
		const f = await fixture();
		const records = [
			f.memory("doc-one", "rare filler filler"),
			f.memory("doc-two", "rare rare filler"),
			f.memory("doc-three", "rare rare rare"),
		];
		const ranked = rankBm25Records("rare", records, defaultBm25Settings());
		const scores = records.map((record) => ranked.find((hit) => hit.id === record.id)!.score);
		expect(scores[1]).toBeGreaterThan(scores[0]);
		expect(scores[2]).toBeGreaterThan(scores[1]);
		expect(scores[2] - scores[1]).toBeLessThan(scores[1] - scores[0]);
	});
	it("normalizes length and exposes the k1=0/b=0 boundary cases", async () => {
		const f = await fixture();
		const short = f.memory("short", "rare filler");
		const long = f.memory("long", `rare ${"filler ".repeat(40)}`);
		const settings = defaultBm25Settings();
		const ranked = rankBm25Records("rare", [short, long], settings);
		expect(ranked[0].id).toBe(short.id);
		for (const options of [
			{ ...settings, b: 0 },
			{ ...settings, k1: 0 },
		]) {
			const equal = rankBm25Records("rare", [short, long], options);
			expect(equal[0].score).toBeCloseTo(equal[1].score, 12);
		}
		expect(Check(bm25SettingsSchema, { ...settings, b: 1.1 })).toBe(false);
		expect(Check(bm25SettingsSchema, { ...settings, k1: -1 })).toBe(false);
	});
	it("keeps empty corpora, zero-length documents and equal scores deterministic", async () => {
		const f = await fixture();
		const first = f.memory("a", "123 please A");
		const second = f.memory("b", "456 please B");
		const records = [first, second].map((record) => ({ ...record, createdAt: "2026-11-17T00:00:00Z" }));
		const ranked = rankBm25Records("！？", records, defaultBm25Settings());
		expect(ranked.map((hit) => hit.id)).toEqual(
			records.map((record) => record.id).sort((a, b) => a.localeCompare(b)),
		);
		expect(ranked.every((hit) => hit.score === 0 && hit.explanation.averageDocumentLength === 4)).toBe(true);
		// Scorer-only empty text exercises division-by-zero handling; persisted keys normally contribute a term.
		const emptyBody: ExperienceBody = { kind: "memory", key: "...", target: "memory", content: "！？" };
		const empty = rankBm25Records(
			"401",
			records.map((record) => ({ ...record, body: emptyBody })),
			defaultBm25Settings(),
		);
		expect(empty.every((hit) => hit.score === 0 && hit.explanation.averageDocumentLength === 0)).toBe(true);
		expect(rankBm25Records("query", [], defaultBm25Settings())).toEqual([]);
	});
	it("computes skill statistics independently and keeps procedures outside the lexical fields", async () => {
		const f = await fixture();
		const memory = f.memory("memory", "rare rare rare");
		const skill = f.save({
			kind: "skill",
			key: "check-limits",
			title: "检查限制",
			whenToUse: "需要核对配置时",
			procedure: "调用 get_export_limits，检查 rare。",
			pitfalls: "核对作用域。",
			verification: "返回成功。",
			toolNames: ["get_export_limits"],
			requiredMemoryKeys: [],
			references: [],
			decision: { classification: "new", candidates: [], reason: "真实读取流程", changeSummary: "保存步骤" },
		});
		const rows = rankBm25Experiences("rare", [memory, skill], defaultBm25Settings());
		expect(rows.find((row) => row.id === skill.id)).toMatchObject({
			keywordScore: 0,
			keywordRank: null,
			keywordAlgorithm: "bm25",
			bm25: { documentCount: 1, matches: [] },
		});
		expect(rows.find((row) => row.id === memory.id)?.bm25?.documentCount).toBe(1);
	});
	it("fuses actual BM25 ranks with vector ranks and binds algorithm changes without regenerating document vectors", async () => {
		const f = await fixture();
		const a = f.memory("first", "alpha alpha");
		const b = f.memory("second", "beta");
		const settings = defaultHybridSettings(0.15, "Offline fixture only.");
		let calls = 0;
		const embedding = createEmbeddingRuntime({
			settings,
			journalRoot: join(f.project.root, "jobs"),
			runDir: join(f.project.root, "run"),
			environment: { DASHSCOPE_API_KEY: "faux-only" },
			fetch: async (_url, init) => {
				calls++;
				return response(String(init?.body).includes("alpha") ? 0 : 1);
			},
		});
		const snapshot = captureLibrary(f.project.scope);
		const index = await prepareVectorIndex({
			snapshot,
			settings,
			runtime: embedding,
			signal: AbortSignal.timeout(5000),
		});
		const rows = rankHybridRecords("alpha", [a, b], index, vector(1), settings);
		expect(rows.find((row) => row.id === a.id)).toMatchObject({
			keywordAlgorithm: "bm25",
			keywordRank: 1,
			vectorRank: 2,
		});
		expect(rows.find((row) => row.id === a.id)?.rrfScore).toBeCloseTo(1 / 61 + 1 / 62, 12);
		expect(rows.find((row) => row.id === b.id)?.keywordScore).toBe(0);
		const changed = { ...settings, lexical: { ...settings.lexical, k1: 0.8 } };
		expect(retrievalSettingsHash(changed)).not.toBe(retrievalSettingsHash(settings));
		expect(embeddingProfileHash(changed)).toBe(embeddingProfileHash(settings));
		expect(() => readVectorIndex(snapshot, changed)).toThrow();
		const before = calls;
		const reindexed = await prepareVectorIndex({
			snapshot,
			settings: changed,
			runtime: embedding,
			signal: AbortSignal.timeout(5000),
		});
		expect(calls).toBe(before);
		expect(reindexed.id).not.toBe(index.id);
		expect(reindexed.documents).toEqual(index.documents);
	});
	it("keeps top-50 fusion windows while delivering only ten skill descriptions and twenty preference-first memories", async () => {
		const f = await fixture("以后 README 默认使用中文。读取当前限制。");
		for (let i = 0; i < 25; i++) f.memory(`observation-${i}`, "alpha observed setting");
		for (let i = 0; i < 15; i++)
			f.save({
				kind: "skill",
				key: `limits-${i}`,
				title: `核对限制 ${i}`,
				whenToUse: "alpha 配置核对",
				procedure: "FULL_PROCEDURE_ONLY：读取 get_export_limits 并核对返回。",
				pitfalls: "核对作用域。",
				verification: "读取成功。",
				toolNames: ["get_export_limits"],
				requiredMemoryKeys: [],
				references: [],
				decision: {
					classification: "new",
					candidates: [],
					reason: "计数用例的原生读取流程",
					changeSummary: "保存测试流程",
				},
			});
		const preferred = saveExperience({
			scope: f.project.scope,
			body: { kind: "memory", key: "readme.language", target: "user", content: "README 默认使用中文。" },
			evidence: resolveEvidence(f.catalog, [
				f.catalog.entries.find((entry) => entry.evidence.role === "user")!.label,
			]),
			baseVersion: null,
		}).record;
		const settings = defaultHybridSettings(0.15, "Offline fixture only.");
		expect(settings.rankWindow).toBe(50);
		const factory: NonNullable<Parameters<typeof createEvolutionV2Session>[0]["embeddingFactory"]> = (options) =>
			createEmbeddingRuntime({
				...options,
				environment: { DASHSCOPE_API_KEY: "faux-only" },
				fetch: async () => response(0),
			});
		const snapshot = captureLibrary(f.project.scope);
		const index = await prepareVectorIndex({
			snapshot,
			settings,
			runtime: factory({
				settings,
				journalRoot: join(f.project.root, "jobs"),
				runDir: join(f.project.root, "learning"),
			}),
			signal: AbortSignal.timeout(20000),
		});
		const records = snapshot.items.map((item) => item.record);
		const byId = new Map(records.map((record) => [record.id, record]));
		const ranks = rankHybridRecords("alpha", records, index, vector(0), settings);
		const memories = ranks.filter((row) => byId.get(row.id)!.body.kind === "memory");
		expect(memories.findIndex((row) => row.id === preferred.id)).toBeGreaterThanOrEqual(20);
		const selectedMemoryIds = [
			preferred.id,
			...memories
				.filter((row) => row.id !== preferred.id)
				.slice(0, 19)
				.map((row) => row.id),
		];
		const catalogIds = ranks
			.filter((row) => byId.get(row.id)!.body.kind === "skill")
			.slice(0, 10)
			.map((row) => row.id);
		// Enlarge character budgets to isolate the item limits instead of failing first on the shared wrapper/sources.
		const budget = { ...recallBudget, memoryChars: 200000, catalogChars: 200000 };
		const engine = createEvolutionV2Session({
			embeddingFactory: factory,
			resolve: () => ({
				scope: f.project.scope,
				mode: "read",
				recallEnabled: true,
				budget,
				retrieval: settings,
				runDir: join(f.project.root, "formal"),
			}),
			onError: (failure) => {
				throw new Error(failure.reason);
			},
		});
		const recipient = await f.project.createSource([evolutionRunTrace, engine.extension]);
		recipient.setResponses([
			(context) => {
				const text = context.messages.map(getMessageText).join("\n");
				for (const id of [...selectedMemoryIds, ...catalogIds]) expect(text).toContain(id);
				for (const record of records.filter(
					(record) => !selectedMemoryIds.includes(record.id) && !catalogIds.includes(record.id),
				))
					expect(text).not.toContain(record.id);
				expect(text).not.toContain("FULL_PROCEDURE_ONLY");
				expect(text).toContain("可以不采用任何候选");
				return fauxAssistantMessage("done");
			},
		]);
		await recipient.session.prompt("alpha");
		await engine.waitForIdle();
		expect(recipient.sessionManager.getEntries()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					customType: "evolution-v2-retrieval",
					data: expect.objectContaining({
						budget,
						selectedMemoryIds,
						catalogIds,
						skipped: expect.arrayContaining([
							expect.objectContaining({ reason: expect.stringContaining("top-20 memory") }),
							expect.objectContaining({ reason: expect.stringContaining("top-10 skill") }),
						]),
					}),
				}),
			]),
		);
		expect(captureLibrary(f.project.scope).head).toBe(snapshot.head);
	}, 30000);
	it("applies character budgets after the item prefix, supports zero items and leaves hidden dependencies readable", async () => {
		const f = await fixture();
		const large = f.memory("large", "alpha ".repeat(2000));
		const small = f.memory("small", "other observed setting");
		const skills = ["alpha", "other"].map((term) =>
			f.save({
				kind: "skill",
				key: `${term}-limits`,
				title: `${term} limits`,
				whenToUse: term === "alpha" ? "alpha ".repeat(2000) : "other 配置核对",
				procedure: "读取 get_export_limits。",
				pitfalls: "核对作用域。",
				verification: "读取成功。",
				toolNames: ["get_export_limits"],
				requiredMemoryKeys: ["small"],
				references: [],
				decision: { classification: "new", candidates: [], reason: "原生读取流程", changeSummary: "保存测试流程" },
			}),
		);
		const context = {
			snapshot: captureLibrary(f.project.scope),
			scope: f.project.scope,
			toolNames: ["get_export_limits"],
			budget: { ...recallBudget, memoryItems: 1, catalogItems: 1, memoryChars: 1500, catalogChars: 1500 },
			audit: () => {},
			retrieval: {
				rank: async (query: string, records: Parameters<typeof rankBm25Experiences>[1]) =>
					rankBm25Experiences(query, records, defaultBm25Settings()),
			},
		};
		const result = await renderRecall(context, "alpha");
		expect(result.selectedMemoryIds).toEqual([]);
		expect(result.catalogIds).toEqual([]);
		expect(result.skipped).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: large.id, reason: expect.stringContaining("context budget") }),
				expect.objectContaining({ id: small.id, reason: expect.stringContaining("top-1 memory") }),
				expect.objectContaining({ id: skills[0].id, reason: expect.stringContaining("catalog budget") }),
				expect.objectContaining({ id: skills[1].id, reason: expect.stringContaining("top-1 skill") }),
			]),
		);
		const zero = await renderRecall(
			{ ...context, budget: { ...recallBudget, memoryItems: 0, catalogItems: 0 } },
			"alpha",
		);
		expect(zero.selectedMemoryIds).toEqual([]);
		expect(zero.catalogIds).toEqual([]);
		expect(await executeRead(context, "evolution_memory_view", { id: small.id })).toMatchObject({ status: "ok" });
		expect(await executeRead(context, "evolution_skill_view", { id: skills[1].id })).toMatchObject({
			status: "ok",
			data: {
				id: skills[1].id,
				dependencies: [expect.objectContaining({ id: small.id })],
			},
		});
	});
	it("delivers BM25+vector recall through a real frozen Pi session and reuses the query for a helper search", async () => {
		const f = await fixture();
		const saved = f.memory("lookup", "rare observed setting");
		const settings = defaultHybridSettings(0.15, "Offline fixture only.");
		let calls = 0;
		const factory: NonNullable<Parameters<typeof createEvolutionV2Session>[0]["embeddingFactory"]> = (options) =>
			createEmbeddingRuntime({
				...options,
				environment: { DASHSCOPE_API_KEY: "faux-only" },
				fetch: async () => {
					calls++;
					return response(0);
				},
			});
		const snapshot = captureLibrary(f.project.scope);
		await prepareVectorIndex({
			snapshot,
			settings,
			runtime: factory({
				settings,
				journalRoot: join(f.project.root, "jobs"),
				runDir: join(f.project.root, "learning"),
			}),
			signal: AbortSignal.timeout(5000),
		});
		const engine = createEvolutionV2Session({
			embeddingFactory: factory,
			resolve: () => ({
				scope: f.project.scope,
				mode: "read",
				recallEnabled: true,
				retrieval: settings,
				runDir: join(f.project.root, "formal"),
			}),
			onError: (failure) => {
				throw new Error(failure.reason);
			},
		});
		const recipient = await f.project.createSource([evolutionRunTrace, engine.extension]);
		recipient.setResponses([
			(context) => {
				expect(context.messages.map(getMessageText).join("\n")).toContain("rare observed setting");
				return fauxAssistantMessage([fauxToolCall("evolution_memory_search", { query: "rare" })], {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("done"),
		]);
		const before = calls;
		await recipient.session.prompt("rare");
		await engine.waitForIdle();
		expect(calls).toBe(before + 1);
		expect(readVectorIndex(snapshot, settings).documents).toHaveLength(1);
		expect(recipient.sessionManager.getEntries()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					customType: "evolution-v2-hybrid-ranking",
					data: expect.objectContaining({
						lexical: settings.lexical,
						ranks: expect.arrayContaining([
							expect.objectContaining({
								id: saved.id,
								keywordAlgorithm: "bm25",
								bm25: expect.objectContaining({ documentCount: 1 }),
							}),
						]),
					}),
				}),
			]),
		);
	});
});

function vector(position: number): number[] {
	return Array.from({ length: 1024 }, (_, i) => (i === position ? 1 : 0));
}

function response(position: number): Response {
	return new Response(
		JSON.stringify({
			request_id: "faux-bm25",
			output: { embeddings: [{ index: 0, type: "vl", embedding: vector(position) }] },
			usage: { input_tokens: 3, image_tokens: 0, total_tokens: 3 },
		}),
	);
}
