/** Verifies real V2 sources and hybrid plumbing using harness/faux and controlled HTTP responses only. */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { evolutionDigest } from "../../../../.pi/lib/evolution/storage.ts";
import { createEmbeddingRuntime } from "../../../../.pi/lib/evolution-v2/embedding-client.ts";
import { inspectEmbeddingBilling, retryEmbeddingAttempt } from "../../../../.pi/lib/evolution-v2/embedding-journal.ts";
import {
	defaultHybridSettings,
	type EmbeddingAttempt,
	type EmbeddingFactory,
} from "../../../../.pi/lib/evolution-v2/embedding-types.ts";
import { buildEvidenceCatalog, resolveEvidence } from "../../../../.pi/lib/evolution-v2/evidence.ts";
import {
	createHybridRetrieval,
	createLibraryRetrieval,
	rankHybridRecords,
} from "../../../../.pi/lib/evolution-v2/hybrid-retrieval.ts";
import { executeRead, renderRecall } from "../../../../.pi/lib/evolution-v2/recall.ts";
import { reviewExperience } from "../../../../.pi/lib/evolution-v2/review.ts";
import { createEvolutionV2Session } from "../../../../.pi/lib/evolution-v2/session.ts";
import {
	captureLibrary,
	saveExperience,
	scopeDirectory,
	selectExperience,
} from "../../../../.pi/lib/evolution-v2/store.ts";
import type { ExperienceBody } from "../../../../.pi/lib/evolution-v2/types.ts";
import { recallBudget } from "../../../../.pi/lib/evolution-v2/types.ts";
import {
	chunkIndexText,
	experienceIndexText,
	prepareVectorIndex,
	readVectorIndex,
} from "../../../../.pi/lib/evolution-v2/vector-index.ts";
import { createEvolutionFactProject, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";
import { getMessageText } from "./harness.ts";

describe("V2 keyword and Qwen vector retrieval", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		while (projects.length) projects.pop()?.cleanup();
	});
	async function fixture() {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const attempts: EmbeddingAttempt[] = [];
		const options = {
			settings: defaultHybridSettings(0.15, "Faux test conversion; not a market exchange rate."),
			journalRoot: join(project.root, "embedding-jobs"),
			runDir: join(project.root, "embedding-run"),
			environment: { DASHSCOPE_API_KEY: "faux-test-key" },
			hooks: {
				reserve: async () => true,
				settle: async (attempt: EmbeddingAttempt) => {
					attempts.push(attempt);
				},
			},
		};
		return { project, attempts, options };
	}
	async function learned(label = "读取当前限制。") {
		const f = await fixture();
		const source = await f.project.createSource();
		const run = await runEvolutionFactTask(source, label);
		const catalog = buildEvidenceCatalog(f.project.scope, run.source);
		const proof = resolveEvidence(catalog, [catalog.entries.find((entry) => entry.evidence.role === "tool")!.label]);
		const save = (body: ExperienceBody, baseVersion: string | null = null) =>
			saveExperience({
				scope: f.project.scope,
				body,
				evidence: proof,
				baseVersion,
			});
		return { ...f, source, run, save, catalog };
	}
	it("uses the native Qwen text request and vl response, records usage, and reuses a complete result", async () => {
		const f = await fixture();
		let calls = 0;
		const fetcher: typeof fetch = async (url, init) => {
			calls++;
			expect(String(url)).toBe(f.options.settings.profile.endpoint);
			expect(JSON.parse(String(init?.body))).toEqual({
				model: "qwen3-vl-embedding",
				input: { contents: [{ text: "查询联系人" }] },
				parameters: { dimension: 1024, enable_fusion: false },
			});
			return response();
		};
		const runtime = createEmbeddingRuntime({ ...f.options, fetch: fetcher });
		const value = await runtime.embedText("查询联系人", "embedding_index", AbortSignal.timeout(1000));
		expect(value.vector).toHaveLength(1024);
		expect(value.vector[0]).toBe(1);
		expect(f.attempts).toMatchObject([
			{ state: "reported", usage: { inputTokens: 7, imageTokens: 0, totalTokens: 7 } },
		]);
		await runtime.embedText("查询联系人", "embedding_index", AbortSignal.timeout(1000));
		expect(calls).toBe(1);
		for (const entry of readdirSync(f.options.journalRoot, { recursive: true, withFileTypes: true })) {
			if (entry.isFile())
				expect(readFileSync(join(entry.parentPath, entry.name), "utf8")).not.toContain("faux-test-key");
		}
	});
	it("counts a billed invalid vector and never retries that operation implicitly", async () => {
		const f = await fixture();
		let calls = 0;
		const runtime = createEmbeddingRuntime({
			...f.options,
			fetch: async () => {
				calls++;
				return response([0]);
			},
		});
		await expect(runtime.embedText("bad vector", "embedding_index", AbortSignal.timeout(1000))).rejects.toThrow(
			"vector",
		);
		expect(f.attempts).toMatchObject([{ state: "reported", usage: { inputTokens: 7 } }]);
		await expect(runtime.embedText("bad vector", "embedding_index", AbortSignal.timeout(1000))).rejects.toThrow();
		expect(calls).toBe(1);
	});
	it("does not resend an operation claimed by another runtime while its response is pending", async () => {
		const f = await fixture();
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<Response>();
		let sends = 0;
		const fetcher: typeof fetch = async () => {
			sends++;
			started.resolve();
			return gate.promise;
		};
		const first = createEmbeddingRuntime({ ...f.options, fetch: fetcher });
		const second = createEmbeddingRuntime({ ...f.options, fetch: fetcher });
		const pending = first.embedText("same operation", "embedding_index", AbortSignal.timeout(5000));
		await started.promise;
		try {
			await expect(second.embedText("same operation", "embedding_index", AbortSignal.timeout(1000))).rejects.toThrow(
				"claimed",
			);
			expect(sends).toBe(1);
		} finally {
			gate.resolve(response());
		}
		await pending;
		expect(f.attempts).toHaveLength(1);
	});
	it.each([
		{ name: "empty", embeddings: [] },
		{
			name: "multiple",
			embeddings: [
				{ index: 0, type: "vl", embedding: unit(1, 0) },
				{ index: 0, type: "vl", embedding: unit(1, 0) },
			],
		},
		{ name: "index", embeddings: [{ index: 1, type: "vl", embedding: unit(1, 0) }] },
		{ name: "type", embeddings: [{ index: 0, type: "text", embedding: unit(1, 0) }] },
		{ name: "dimension", embeddings: [{ index: 0, type: "vl", embedding: [1, 0] }] },
		{ name: "zero norm", embeddings: [{ index: 0, type: "vl", embedding: unit(0, 0) }] },
		{ name: "non-finite", embeddings: [{ index: 0, type: "vl", embedding: [Infinity, ...unit(1, 0).slice(1)] }] },
	])("rejects $name while retaining valid reported usage", async ({ embeddings }) => {
		const f = await fixture();
		const runtime = createEmbeddingRuntime({
			...f.options,
			fetch: async () =>
				new Response(
					JSON.stringify({
						request_id: "faux-invalid",
						output: { embeddings },
						usage: { input_tokens: 7, image_tokens: 0, total_tokens: 7 },
					}),
				),
		});
		await expect(
			runtime.embedText("invalid response", "embedding_query", AbortSignal.timeout(1000)),
		).rejects.toThrow();
		expect(f.attempts).toMatchObject([{ state: "reported" }]);
		expect(f.attempts[0].estimatedCny).toBeCloseTo(0.0000049, 12);
	});
	it.each(["missing usage", "cancelled"])(
		"retains the reservation for %s and requires an explicit retry",
		async (fault) => {
			const f = await fixture();
			const controller = new AbortController();
			const runtime = createEmbeddingRuntime({
				...f.options,
				fetch: async () => {
					if (fault === "cancelled") {
						controller.abort(new Error("faux cancellation"));
						throw new Error("cancelled");
					}
					return new Response(JSON.stringify({ request_id: "unknown", output: { embeddings: [] } }));
				},
			});
			await expect(runtime.embedText("ambiguous", "embedding_index", controller.signal)).rejects.toThrow();
			expect(f.attempts[0].state).toBe("unknown");
			const directory = join(f.options.journalRoot, readdirSync(f.options.journalRoot)[0]);
			expect(() => retryEmbeddingAttempt(directory, f.attempts[0].attemptId, "显式纠正", false)).toThrow(
				"ambiguous",
			);
			const child = retryEmbeddingAttempt(directory, f.attempts[0].attemptId, "保留未知费用，用户显式重试", true);
			expect(child).toContain("retries");
		},
	);
	it("retains unknown billing and sends nothing after a transport failure", async () => {
		const f = await fixture();
		let calls = 0;
		const runtime = createEmbeddingRuntime({
			...f.options,
			fetch: async () => {
				calls++;
				throw new Error("faux transport");
			},
		});
		await expect(runtime.embedText("unknown", "embedding_query", AbortSignal.timeout(1000))).rejects.toThrow();
		expect(f.attempts).toMatchObject([{ state: "unknown", usage: null }]);
		expect(inspectEmbeddingBilling([f.options.runDir])).toMatchObject({
			status: "unknown",
			unknown: 1,
			estimatedUsd: null,
		});
		await expect(
			runtime.embedText("different query", "embedding_query", AbortSignal.timeout(1000)),
		).rejects.toThrow();
		expect(calls).toBe(1);
	});
	it("settles known usage even when the provider omits its request ID", async () => {
		const f = await fixture();
		const runtime = createEmbeddingRuntime({
			...f.options,
			fetch: async () =>
				new Response(
					JSON.stringify({
						usage: { input_tokens: 7, image_tokens: 0, total_tokens: 7 },
						output: { embeddings: [] },
					}),
				),
		});
		await expect(
			runtime.embedText("missing request ID", "embedding_query", AbortSignal.timeout(1000)),
		).rejects.toThrow("request_id");
		expect(f.attempts).toMatchObject([{ state: "reported", usage: { inputTokens: 7 } }]);
	});
	it("checks credentials and conversion before a request and honors a rejected reservation", async () => {
		const f = await fixture();
		let calls = 0;
		const fetcher: typeof fetch = async () => {
			calls++;
			return response();
		};
		const noKey = createEmbeddingRuntime({ ...f.options, environment: {}, fetch: fetcher });
		await expect(noKey.embedText("x", "embedding_query", AbortSignal.timeout(1000))).rejects.toThrow("credential");
		const noRate = createEmbeddingRuntime({ ...f.options, settings: defaultHybridSettings(), fetch: fetcher });
		await expect(noRate.embedText("x", "embedding_query", AbortSignal.timeout(1000))).rejects.toThrow("conversion");
		const rejected = createEmbeddingRuntime({
			...f.options,
			fetch: fetcher,
			hooks: { ...f.options.hooks, reserve: async () => false },
		});
		await expect(rejected.embedText("x", "embedding_query", AbortSignal.timeout(1000))).rejects.toThrow("budget");
		expect(calls).toBe(0);
		expect(f.attempts).toEqual([]);
	});
	it("covers long Unicode text without dropping repeated chunks or the final character", () => {
		const text = `${"中文 abc 😀".repeat(9000)}END`;
		const chunks = chunkIndexText(text, 8000);
		expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
		expect(
			chunks.every((chunk) => chunk.bytes <= 8000 && Buffer.from(chunk.text).toString("utf8") === chunk.text),
		).toBe(true);
		expect(chunks.at(-1)?.text).toContain("END");
	});
	it("publishes only complete indexes, reuses them without writes and rejects stale versions or operator changes", async () => {
		const f = await learned();
		const saved = f.save({ kind: "memory", key: "limit", target: "memory", content: "重复观察。".repeat(15000) });
		const snapshot = captureLibrary(f.project.scope);
		let calls = 0;
		const runtime = createEmbeddingRuntime({
			...f.options,
			fetch: async () => {
				calls++;
				return response();
			},
		});
		const index = await prepareVectorIndex({
			snapshot,
			settings: f.options.settings,
			runtime,
			signal: AbortSignal.timeout(10000),
		});
		expect(index.documents[0].chunks.length).toBeGreaterThan(2);
		expect(index.documents[0].textHash).toBe(evolutionDigest(experienceIndexText(saved.record)));
		const before = calls;
		expect(
			await prepareVectorIndex({
				snapshot,
				settings: f.options.settings,
				runtime,
				signal: AbortSignal.timeout(1000),
			}),
		).toEqual(index);
		expect(calls).toBe(before);
		expect(() =>
			readVectorIndex(snapshot, {
				...f.options.settings,
				profile: { ...f.options.settings.profile, dimension: 512 },
			}),
		).toThrow();
		f.save({ kind: "memory", key: "limit", target: "memory", content: "新版本。" }, saved.record.id);
		expect(() => readVectorIndex(captureLibrary(f.project.scope), f.options.settings)).toThrow();
		selectExperience(f.project.scope, saved.record.id, "select", "选择原版本以测试人工失效。");
		expect(() => readVectorIndex(snapshot, f.options.settings)).toThrow("operator");
	});
	it("stops partial index publication when one paid request fails", async () => {
		const f = await learned();
		f.save({ kind: "memory", key: "long", target: "memory", content: "a".repeat(8100) + "b".repeat(8100) });
		const snapshot = captureLibrary(f.project.scope);
		let calls = 0;
		const runtime = createEmbeddingRuntime({
			...f.options,
			fetch: async () => {
				calls++;
				if (calls > 1) throw new Error("faux interruption");
				return response();
			},
		});
		await expect(
			prepareVectorIndex({ snapshot, settings: f.options.settings, runtime, signal: AbortSignal.timeout(10000) }),
		).rejects.toThrow();
		expect(() => readVectorIndex(snapshot, f.options.settings)).toThrow();
		expect(f.attempts.map((attempt) => attempt.state)).toEqual(["reported", "unknown"]);
	});
	it("does not publish an index after an in-flight operator change and configures a separate deadline", async () => {
		const f = await learned();
		const saved = f.save({ kind: "memory", key: "limit", target: "memory", content: "观察" });
		const snapshot = captureLibrary(f.project.scope);
		const controller = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		const runtime = createEmbeddingRuntime({
			...f.options,
			fetch: async () => {
				selectExperience(f.project.scope, saved.record.id, "disable", "索引请求期间停用");
				return response();
			},
		});
		await expect(
			prepareVectorIndex({ snapshot, settings: f.options.settings, runtime, signal: new AbortController().signal }),
		).rejects.toThrow("operator");
		expect(timeout).toHaveBeenCalledWith(300000);
		expect(timeout).toHaveBeenCalledWith(30000);
		expect(f.attempts[0].state).toBe("reported");
		expect(() => readVectorIndex(snapshot, f.options.settings)).toThrow();
	});
	it("stops index publication on its deadline and retains already reported usage", async () => {
		const f = await learned();
		f.save({ kind: "memory", key: "limit", target: "memory", content: "观察" });
		const snapshot = captureLibrary(f.project.scope);
		const controller = new AbortController();
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		const runtime = createEmbeddingRuntime({
			...f.options,
			fetch: async () => {
				controller.abort(new Error("faux index deadline"));
				return response();
			},
		});
		await expect(
			prepareVectorIndex({ snapshot, settings: f.options.settings, runtime, signal: new AbortController().signal }),
		).rejects.toThrow("index deadline");
		expect(f.attempts[0].state).toBe("reported");
		expect(() => readVectorIndex(snapshot, f.options.settings)).toThrow();
	});
	it("does not rebuild a missing pinned index when learning switches to frozen mode", async () => {
		const f = await learned();
		f.save({ kind: "memory", key: "limit", target: "memory", content: "观察" });
		const snapshot = captureLibrary(f.project.scope);
		let mode: "prepare" | "frozen" = "prepare";
		let sends = 0;
		const embedding = createEmbeddingRuntime({
			...f.options,
			fetch: async () => {
				sends++;
				return response();
			},
		});
		const retrieval = createLibraryRetrieval({
			settings: f.options.settings,
			embedding,
			snapshot: () => snapshot,
			mode: () => mode,
			audit: () => {},
		});
		mode = "frozen";
		await expect(
			retrieval.rank(
				"query",
				snapshot.items.map((item) => item.record),
				new AbortController().signal,
			),
		).rejects.toThrow();
		expect(sends).toBe(0);
		expect(() => readVectorIndex(snapshot, f.options.settings)).toThrow();
	});
	it("enforces actual request and cost limits before another HTTP send", async () => {
		const f = await fixture();
		let sends = 0;
		const fetcher: typeof fetch = async () => {
			sends++;
			return response();
		};
		const runtime = createEmbeddingRuntime({
			...f.options,
			settings: { ...f.options.settings, queryMaxRequests: 2 },
			fetch: fetcher,
		});
		await runtime.embedText("one", "embedding_query", AbortSignal.timeout(1000));
		await runtime.embedText("two", "embedding_query", AbortSignal.timeout(1000));
		await expect(runtime.embedText("three", "embedding_query", AbortSignal.timeout(1000))).rejects.toThrow(
			"request budget",
		);
		const capped = createEmbeddingRuntime({
			...f.options,
			settings: { ...f.options.settings, maxEstimatedUsd: 1e-12 },
			fetch: fetcher,
		});
		await expect(capped.embedText("capped", "embedding_index", AbortSignal.timeout(1000))).rejects.toThrow(
			"cost budget",
		);
		expect(sends).toBe(2);
	});
	it("actually combines lexical and semantic ranks, including zero-term matches, and caches only within a runtime", async () => {
		const f = await learned();
		const a = f.save({ kind: "memory", key: "first", target: "memory", content: "alpha" });
		const b = f.save({ kind: "memory", key: "second", target: "memory", content: "beta" });
		const snapshot = captureLibrary(f.project.scope);
		let calls = 0;
		const embedding = createEmbeddingRuntime({
			...f.options,
			fetch: async (_url, init) => {
				calls++;
				const input = String(init?.body);
				return response(input.includes("alpha") ? unit(1, 0) : unit(0, 1));
			},
		});
		const index = await prepareVectorIndex({
			snapshot,
			settings: f.options.settings,
			runtime: embedding,
			signal: AbortSignal.timeout(10000),
		});
		const records = snapshot.items.map((item) => item.record);
		const rows = rankHybridRecords("alpha", records, index, unit(0, 1), f.options.settings);
		const row = rows.find((item) => item.id === a.record.id)!;
		expect(row.rrfScore).toBeCloseTo(1 / 61 + 1 / 62);
		const ranks = createHybridRetrieval({
			settings: f.options.settings,
			embedding,
			resolveIndex: async () => index,
			audit: () => {},
		});
		const before = calls;
		const semantic = await ranks.rank("gamma", records, AbortSignal.timeout(1000));
		expect(semantic[0].id).toBe(b.record.id);
		expect(semantic[0].keywordScore).toBe(0);
		await ranks.rank("gamma", records, AbortSignal.timeout(1000));
		expect(calls).toBe(before + 1);
		await ranks.rank("", records, AbortSignal.timeout(1000));
		await ranks.rank("empty", [], AbortSignal.timeout(1000));
		expect(calls).toBe(before + 1);
	});
	it("keeps a skill's top window independent of two hundred memories", async () => {
		const f = await learned();
		const memory = f.save({ kind: "memory", key: "seed", target: "memory", content: "alpha" }).record;
		const skill = f.save({
			kind: "skill",
			key: "inspect-limit",
			title: "核对限制",
			whenToUse: "核对当前限制",
			procedure: "调用 get_export_limits 并读取返回。",
			pitfalls: "核对作用域。",
			verification: "返回成功。",
			toolNames: ["get_export_limits"],
			requiredMemoryKeys: [],
			references: [],
			decision: { classification: "new", candidates: [], reason: "空库流程", changeSummary: "保留真实流程" },
		}).record;
		const snapshot = captureLibrary(f.project.scope);
		const embedding = createEmbeddingRuntime({ ...f.options, fetch: async () => response() });
		const index = await prepareVectorIndex({
			snapshot,
			settings: f.options.settings,
			runtime: embedding,
			signal: AbortSignal.timeout(1000),
		});
		// Ranking is pure: synthetic copies test candidate counts; native provenance was validated before this boundary.
		const memories = Array.from({ length: 200 }, (_, i) => ({ ...memory, id: evolutionDigest(i) }));
		const records = [...memories, skill];
		const memoryDoc = index.documents.find((document) => document.id === memory.id)!;
		const enlarged = {
			...index,
			documents: [
				...memories.map((record) => ({ ...memoryDoc, id: record.id })),
				index.documents.find((document) => document.id === skill.id)!,
			],
		};
		const rows = rankHybridRecords("unrelated", records, enlarged, unit(1, 0), f.options.settings);
		expect(rows.find((row) => row.id === skill.id)?.vectorRank).toBe(1);
		expect(
			rows.filter((row) => memories.some((record) => record.id === row.id) && row.vectorRank !== null),
		).toHaveLength(50);
	});
	it.each(["source", "operator"])(
		"rechecks %s after the paid query before returning automatic context",
		async (change) => {
			const f = await learned();
			const saved = f.save({ kind: "memory", key: "limit", target: "memory", content: "RECALLED_OBSERVATION" });
			const snapshot = captureLibrary(f.project.scope);
			const indexer = createEmbeddingRuntime({ ...f.options, fetch: async () => response() });
			await prepareVectorIndex({
				snapshot,
				settings: f.options.settings,
				runtime: indexer,
				signal: AbortSignal.timeout(1000),
			});
			const query = createEmbeddingRuntime({
				...f.options,
				fetch: async () => {
					if (change === "operator") selectExperience(f.project.scope, saved.record.id, "disable", "请求期间停用");
					else
						writeFileSync(
							f.run.source.sessionFile,
							readFileSync(f.run.source.sessionFile, "utf8").replace("读取当前限制", "来源已改变"),
						);
					return response();
				},
			});
			const retrieval = createLibraryRetrieval({
				settings: f.options.settings,
				embedding: query,
				snapshot: () => snapshot,
				mode: "frozen",
				audit: () => {},
			});
			await expect(
				renderRecall(
					{
						snapshot,
						scope: f.project.scope,
						toolNames: ["get_export_limits"],
						budget: recallBudget,
						retrieval,
						audit: () => {},
					},
					"related query",
				),
			).rejects.toThrow();
			expect(f.attempts.at(-1)?.state).toBe("reported");
		},
	);
	it("uses the complete frozen index in a real Pi session without changing library bytes", async () => {
		const f = await learned();
		const saved = f.save({ kind: "memory", key: "limit", target: "memory", content: "PINNED_HYBRID_MEMORY" });
		const snapshot = captureLibrary(f.project.scope);
		const embedding = createEmbeddingRuntime({ ...f.options, fetch: async () => response() });
		await prepareVectorIndex({
			snapshot,
			settings: f.options.settings,
			runtime: embedding,
			signal: AbortSignal.timeout(1000),
		});
		const errors: string[] = [];
		let queries = 0;
		const engine = createEvolutionV2Session({
			embeddingFactory: (options) =>
				createEmbeddingRuntime({
					...f.options,
					...options,
					fetch: async () => {
						queries++;
						return response();
					},
				}),
			resolve: () => ({
				scope: f.project.scope,
				mode: "read",
				recallEnabled: true,
				retrieval: f.options.settings,
				runDir: join(f.project.root, "formal"),
			}),
			onError: (failure) => errors.push(failure.reason),
		});
		const recipient = await f.project.createSource([evolutionRunTrace, engine.extension]);
		const root = scopeDirectory(f.project.scope);
		const hashes = () =>
			readdirSync(root, { recursive: true, withFileTypes: true })
				.filter((entry) => entry.isFile())
				.map((entry) => [
					join(entry.parentPath, entry.name),
					evolutionDigest(readFileSync(join(entry.parentPath, entry.name), "utf8")),
				]);
		const before = hashes();
		recipient.setResponses([
			(context) => {
				expect(context.messages.map(getMessageText).join("\n")).toContain("PINNED_HYBRID_MEMORY");
				return fauxAssistantMessage([fauxToolCall("evolution_memory_search", { query: "related query" })], {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("使用已引用版本。"),
		]);
		await recipient.session.prompt("related query");
		await engine.waitForIdle();
		expect(queries).toBe(1);
		expect(errors).toEqual([]);
		expect(hashes()).toEqual(before);
		expect(recipient.sessionManager.getEntries()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					customType: "evolution-v2-hybrid-ranking",
					data: expect.objectContaining({ indexId: readVectorIndex(snapshot, f.options.settings).id }),
				}),
			]),
		);
		expect(saved.record.id).toBe(snapshot.items[0].record.id);
	});
	it("stops review before another chat request after a cloud query fails", async () => {
		const f = await learned();
		f.save({ kind: "memory", key: "limit", target: "memory", content: "observation" });
		const settings = f.options.settings;
		const embeddingFactory: EmbeddingFactory = (options) =>
			createEmbeddingRuntime({
				...f.options,
				...options,
				fetch: async (_url, init) =>
					String(init?.body).includes("fail-query") ? Promise.reject(new Error("faux cloud failure")) : response(),
			});
		f.project.learner.setResponses([
			fauxAssistantMessage([fauxToolCall("evolution_memory_search", { query: "fail-query" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("MUST_NOT_BE_REQUESTED"),
		]);
		const result = await reviewExperience({
			scope: f.project.scope,
			source: f.run.source,
			model: f.project.learner.getModel(),
			modelRuntime: f.project.learner.session.modelRuntime,
			toolNames: ["get_export_limits"],
			retrieval: settings,
			embeddingFactory,
		});
		expect(result.result.infrastructureFailure).toBe(true);
		expect(result.result.requests).toBe(1);
		expect(result.result.reads[0].status).toBe("error");
	});
	it("keeps empty-group queries free and loads skill dependencies directly with whole-bundle limits", async () => {
		const f = await learned();
		const memory = f.save({ kind: "memory", key: "required", target: "memory", content: "DEPENDENCY_BODY" });
		const skill = f.save({
			kind: "skill",
			key: "inspect-limit",
			title: "读取流程",
			whenToUse: "检查服务",
			procedure: "读取 get_export_limits。",
			pitfalls: "检查作用域。",
			verification: "返回成功。",
			toolNames: ["get_export_limits"],
			requiredMemoryKeys: ["required"],
			references: [],
			decision: { classification: "new", candidates: [], reason: "建立流程", changeSummary: "保存来源" },
		});
		let calls = 0;
		const embedding = createEmbeddingRuntime({
			...f.options,
			fetch: async () => {
				calls++;
				return response();
			},
		});
		const snapshot = captureLibrary(f.project.scope);
		await prepareVectorIndex({
			snapshot,
			settings: f.options.settings,
			runtime: embedding,
			signal: AbortSignal.timeout(1000),
		});
		const retrieval = createLibraryRetrieval({
			settings: f.options.settings,
			embedding,
			snapshot: () => snapshot,
			mode: "frozen",
			audit: () => {},
		});
		const reader = {
			snapshot,
			scope: f.project.scope,
			toolNames: ["get_export_limits"],
			retrieval,
			budget: { ...recallBudget, memoryChars: 0 },
			audit: () => {},
		};
		const automatic = await renderRecall(reader, "unrelated wording");
		expect(automatic.selectedMemoryIds).toEqual([]);
		expect(automatic.catalogIds).toEqual([skill.record.id]);
		const before = calls;
		expect(JSON.stringify(await executeRead(reader, "evolution_skill_view", { id: skill.record.id }))).toContain(
			"DEPENDENCY_BODY",
		);
		expect(calls).toBe(before);
		expect(
			(
				await executeRead({ ...reader, budget: { ...reader.budget, readChars: 1 } }, "evolution_skill_view", {
					id: skill.record.id,
				})
			).status,
		).toBe("error");
		const empty = await executeRead({ ...reader, snapshot: null }, "evolution_memory_search", {
			query: "known text",
		});
		expect(empty).toMatchObject({ status: "ok", data: { items: [] } });
		expect(calls).toBe(before);
		selectExperience(f.project.scope, memory.record.id, "disable", "失效依赖");
		expect((await executeRead(reader, "evolution_skill_view", { id: skill.record.id })).status).toBe("error");
	});
	it("prioritizes an explicit user preference after hybrid ranking", async () => {
		const f = await learned("以后 README 默认使用中文。读取当前限制。");
		const environment = f.save({ kind: "memory", key: "export", target: "memory", content: "export environment" });
		const label = f.catalog.entries.find((entry) => entry.evidence.role === "user")!.label;
		const preferred = saveExperience({
			scope: f.project.scope,
			body: { kind: "memory", key: "readme.language", target: "user", content: "README 默认使用中文。" },
			evidence: resolveEvidence(f.catalog, [label]),
			baseVersion: null,
		});
		const snapshot = captureLibrary(f.project.scope);
		const embedding = createEmbeddingRuntime({ ...f.options, fetch: async () => response() });
		await prepareVectorIndex({
			snapshot,
			settings: f.options.settings,
			runtime: embedding,
			signal: AbortSignal.timeout(5000),
		});
		const retrieval = createLibraryRetrieval({
			settings: f.options.settings,
			embedding,
			snapshot: () => snapshot,
			mode: "frozen",
			audit: () => {},
		});
		const result = await renderRecall(
			{
				snapshot,
				scope: f.project.scope,
				toolNames: ["get_export_limits"],
				budget: recallBudget,
				retrieval,
				audit: () => {},
			},
			"export",
		);
		expect(result.ranks.find((row) => row.id === environment.record.id)!.rrfScore).toBeGreaterThan(
			result.ranks.find((row) => row.id === preferred.record.id)!.rrfScore,
		);
		expect(result.selectedMemoryIds[0]).toBe(preferred.record.id);
	});
	it("preserves successful review writes when final indexing fails and refuses to freeze", async () => {
		const f = await learned();
		const engine = createEvolutionV2Session({
			embeddingFactory: (options) =>
				createEmbeddingRuntime({
					...f.options,
					...options,
					fetch: async () => {
						throw new Error("faux final index failure");
					},
				}),
			resolve: () => ({
				scope: f.project.scope,
				mode: "learn",
				recallEnabled: true,
				retrieval: f.options.settings,
				runDir: join(f.project.root, "new-learning"),
				learning: {
					scope: f.project.scope,
					model: f.project.learner.getModel(),
					modelRuntime: f.project.learner.session.modelRuntime,
					toolNames: ["get_export_limits"],
				},
			}),
			onError: () => {},
		});
		const source = await f.project.createSource([evolutionRunTrace, engine.extension]);
		f.project.learner.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("evolution_memory_manage", {
						action: "create",
						draft: {
							kind: "memory",
							key: "new-observation",
							target: "memory",
							content: "工具返回限制，需要核对。",
							evidenceRefs: ["E2"],
						},
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		await runEvolutionFactTask(source, "读取当前限制。");
		await expect(engine.waitForIdle()).rejects.toThrow("index failure");
		expect(captureLibrary(f.project.scope).items).toHaveLength(1);
		expect(() => readVectorIndex(captureLibrary(f.project.scope), f.options.settings)).toThrow();
	});
});

function response(vector: number[] = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0))): Response {
	return new Response(
		JSON.stringify({
			request_id: "faux-qwen-request",
			output: { embeddings: [{ index: 0, type: "vl", embedding: vector }] },
			usage: { input_tokens: 7, image_tokens: 0, total_tokens: 7 },
		}),
		{ status: 200 },
	);
}
function unit(first: number, second: number): number[] {
	return Array.from({ length: 1024 }, (_, i) => (i === 0 ? first : i === 1 ? second : 0));
}
