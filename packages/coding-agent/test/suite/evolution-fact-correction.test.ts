/** Exercises fresh native read-only evidence, immutable correction relations, and automatic queue integration. */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import {
	type EvolutionFactReobservationResult,
	type EvolutionFactReobserver,
	readEvolutionFactCorrection,
	reobserveEvolutionFactConflict,
} from "../../../../.pi/lib/evolution/fact-correction.ts";
import { consolidateEvolutionFactKey } from "../../../../.pi/lib/evolution/fact-knowledge.ts";
import { createEvolutionFactLearning } from "../../../../.pi/lib/evolution/fact-learning.ts";
import { EvolutionFactQueue, type EvolutionFactQueueFailure } from "../../../../.pi/lib/evolution/fact-queue.ts";
import { retrieveEvolutionFacts } from "../../../../.pi/lib/evolution/fact-retriever.ts";
import { listEvolutionFacts, saveEvolutionFact } from "../../../../.pi/lib/evolution/fact-store.ts";
import { createEvolutionFactProject, latestEvolutionFact, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";
import { getMessageText } from "./harness.ts";

describe("evolution fact correction", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
	const learners: ReturnType<typeof createEvolutionFactLearning>[] = [];

	afterEach(async () => {
		for (const learning of learners.splice(0)) await learning.queue.close();
		while (projects.length > 0) projects.pop()?.cleanup();
	});

	async function fixture() {
		const project = await createEvolutionFactProject();
		projects.push(project);
		let limit = 200;
		const source = await project.createSource(undefined, () => limit);
		const firstRun = await runEvolutionFactTask(source, "first limit");
		const first = saveEvolutionFact(project.scope, firstRun.fact, firstRun.source);
		limit = 100;
		const secondRun = await runEvolutionFactTask(source, "changed limit");
		const second = saveEvolutionFact(project.scope, secondRun.fact, secondRun.source);
		const knowledgeOptions = {
			scope: project.scope,
			key: first.record.fact.key,
			modelRuntime: project.learner.session.modelRuntime,
			model: project.learner.getModel(),
		};
		const base = await consolidateEvolutionFactKey(knowledgeOptions);
		if (base.status !== "completed") throw new Error("Expected a newly recorded value conflict.");
		const probe = await project.createSource(undefined, () => limit);
		let calls = 0;
		const observer: EvolutionFactReobserver = {
			id: "default-export-limit/v1",
			key: first.record.fact.key,
			toolName: "get_export_limits",
			// This host policy covers one fixed export mode; a different condition is not silently corrected.
			accepts: (fact) =>
				fact.key === first.record.fact.key &&
				fact.statement === `当前服务的批量上限为 ${fact.value}。` &&
				fact.beforeAction === `为当前服务创建导出前设置 batchSize=${fact.value}。`,
			observe: async ({ scope, toolCallId, signal }) => {
				expect(scope).toEqual(project.scope);
				signal.throwIfAborted();
				calls++;
				return runEvolutionFactTask(probe, "fresh read-only limit query", toolCallId);
			},
		};
		return {
			project,
			source,
			probe,
			firstRun,
			secondRun,
			first,
			second,
			base,
			observer,
			knowledgeOptions,
			options: { scope: project.scope, observer },
			recall: { scope: project.scope, query: "export batch size", toolNames: ["start_export"] },
			getCalls: () => calls,
			setLimit: (value: number) => {
				limit = value;
			},
		};
	}

	function completed(result: EvolutionFactReobservationResult) {
		if (result.status !== "completed" && result.status !== "existing")
			throw new Error("Expected a reobservation outcome.");
		return result;
	}

	it("corrects a conflict using a new native query, retains old bytes, and recalls the fresh candidate", async () => {
		const f = await fixture();
		const firstBytes = readFileSync(f.first.filePath, "utf8");
		const baseBytes = readFileSync(f.base.resultFile, "utf8");
		const result = completed(await reobserveEvolutionFactConflict(f.options));
		expect(result.record.decision.status).toBe("corrected");
		expect(f.getCalls()).toBe(1);
		expect(f.project.learner.faux.state.callCount).toBe(0);
		const records = listEvolutionFacts(f.project.scope);
		expect(records).toHaveLength(3);
		const correction = readEvolutionFactCorrection(f.project.scope, f.observer.key, records);
		expect(correction).toMatchObject({
			baseVersionId: f.base.revision.id,
			probeId: result.record.probeId,
			status: "candidate",
			effectiveness: "unmeasured",
		});
		expect(correction?.representativeId).not.toBe(f.second.record.id);
		const retrieval = retrieveEvolutionFacts(f.recall);
		expect(retrieval.selected).toHaveLength(1);
		expect(retrieval.selected[0].record.fact.value).toBe(100);
		expect(retrieval.selected[0].record.id).toBe(result.record.savedObservationId);
		expect(retrieval.selected[0].knowledge?.method).toBe("reobservation");
		expect(retrieval.selected[0].recordIds).toHaveLength(3);
		expect(readFileSync(f.first.filePath, "utf8")).toBe(firstBytes);
		expect(readFileSync(f.base.resultFile, "utf8")).toBe(baseBytes);
	});

	it("can establish a fresh value that did not appear in either older observation", async () => {
		const f = await fixture();
		f.setLimit(125);
		completed(await reobserveEvolutionFactConflict(f.options));
		const hit = retrieveEvolutionFacts(f.recall).selected[0];
		expect(hit.record.fact.value).toBe(125);
		expect(hit.record.fact.evidence[0].quote).toBe('"maxBatchSize":125');
		expect(hit.record.fact.beforeAction).toBe("为当前服务创建导出前设置 batchSize=125。");
	});

	it("reuses the current correction even if a different observer is offered later", async () => {
		const f = await fixture();
		await reobserveEvolutionFactConflict(f.options);
		expect(
			(
				await reobserveEvolutionFactConflict({
					...f.options,
					observer: { ...f.observer, id: "replacement-policy/v2" },
				})
			).status,
		).toBe("already-corrected");
		expect(f.getCalls()).toBe(1);
	});

	it("does not query a key without a recorded value-conflict version", async () => {
		const f = await fixture();
		const key = "unrecorded.limit";
		saveEvolutionFact(f.project.scope, { ...f.firstRun.fact, key }, f.firstRun.source);
		saveEvolutionFact(f.project.scope, { ...f.secondRun.fact, key }, f.secondRun.source);
		expect((await reobserveEvolutionFactConflict({ ...f.options, observer: { ...f.observer, key } })).status).toBe(
			"not-applicable",
		);
		expect(f.getCalls()).toBe(0);
		expect(existsSync(join(f.project.root, ".pi", "evolution", "reobservations"))).toBe(false);
	});

	it("does not override a same-value conflict whose applicable conditions remain unclear", async () => {
		const f = await fixture();
		const key = "start_export.uncertain_mode";
		f.setLimit(200);
		const another = await runEvolutionFactTask(f.source, "unclear mode");
		saveEvolutionFact(f.project.scope, { ...f.firstRun.fact, key }, f.firstRun.source);
		saveEvolutionFact(
			f.project.scope,
			{ ...another.fact, key, beforeAction: "Use only for preview exports." },
			another.source,
		);
		f.project.learner.setResponses([fauxAssistantMessage('{"status":"conflict","reason":"Conditions differ."}')]);
		await consolidateEvolutionFactKey({ ...f.knowledgeOptions, key });
		expect(
			(await reobserveEvolutionFactConflict({ ...f.options, observer: { ...f.observer, key, accepts: () => true } }))
				.status,
		).toBe("not-applicable");
		expect(f.getCalls()).toBe(0);
	});

	it("declines old observations outside the host's declared conditions", async () => {
		const f = await fixture();
		writeFileSync(
			f.first.filePath,
			JSON.stringify({
				...f.first.record,
				fact: { ...f.first.record.fact, beforeAction: "Only for another export mode." },
			}),
		);
		await consolidateEvolutionFactKey(f.knowledgeOptions);
		expect(await reobserveEvolutionFactConflict(f.options)).toMatchObject({
			status: "not-applicable",
			reason: "The observations do not all fit this observer's conditions.",
		});
		expect(f.getCalls()).toBe(0);
	});

	it.each(["conditions", "schema", "key", "tool", "old run"] as const)(
		"rejects a fresh response with invalid %s without saving a correction",
		async (invalid) => {
			const f = await fixture();
			const observer: EvolutionFactReobserver = {
				...f.observer,
				toolName: invalid === "tool" ? "another_read_tool" : f.observer.toolName,
				accepts: invalid === "key" ? () => true : f.observer.accepts,
				observe: async ({ toolCallId }) => {
					if (invalid === "old run") return f.secondRun;
					const run = await runEvolutionFactTask(f.probe, "invalid query result", toolCallId);
					if (invalid === "conditions")
						return { ...run, fact: { ...run.fact, beforeAction: "Only for another mode." } };
					if (invalid === "schema") return { ...run, fact: { key: f.observer.key } };
					if (invalid === "key") return { ...run, fact: { ...run.fact, key: "another.key" } };
					return run;
				},
			};
			const result = completed(await reobserveEvolutionFactConflict({ ...f.options, observer }));
			expect(result.record.decision.status).toBe("error");
			expect(result.record.savedObservationId).toBeNull();
			expect(listEvolutionFacts(f.project.scope)).toHaveLength(2);
			expect(retrieveEvolutionFacts(f.recall).selected).toEqual([]);
		},
	);

	it.each(["failed tool", "aborted run"] as const)("rejects a native %s as a correction source", async (invalid) => {
		const f = await fixture();
		const observer: EvolutionFactReobserver = {
			...f.observer,
			observe: async ({ toolCallId }) => {
				const run = await runEvolutionFactTask(f.probe, "unsuccessful source", toolCallId);
				const bytes = readFileSync(run.source.sessionFile, "utf8");
				writeFileSync(
					run.source.sessionFile,
					invalid === "failed tool"
						? bytes.replaceAll('"isError":false', '"isError":true')
						: bytes.replace('"aborted":false', '"aborted":true'),
				);
				return run;
			},
		};
		expect(completed(await reobserveEvolutionFactConflict({ ...f.options, observer })).record.decision.status).toBe(
			"error",
		);
		expect(listEvolutionFacts(f.project.scope)).toHaveLength(2);
	});

	it("rejects a source run that executed an additional tool", async () => {
		const f = await fixture();
		const observer: EvolutionFactReobserver = {
			...f.observer,
			observe: async ({ toolCallId }) => {
				const beforeRunEntryId = f.probe.sessionManager.getLeafId();
				f.probe.setResponses([
					fauxAssistantMessage([fauxToolCall("get_export_limits", {}, { id: "extra-query" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage([fauxToolCall("get_export_limits", {}, { id: toolCallId })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("read twice"),
				]);
				await f.probe.session.prompt("read two times");
				const summary = f.probe.sessionManager
					.getEntries()
					.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-run");
				const sessionFile = f.probe.sessionManager.getSessionFile();
				if (!summary || !sessionFile) throw new Error("Expected a native probe summary.");
				return {
					source: {
						sessionId: f.probe.sessionManager.getSessionId(),
						sessionFile,
						beforeRunEntryId,
						sourceSummaryEntryId: summary.id,
					},
					fact: latestEvolutionFact(f.probe),
				};
			},
		};
		expect(completed(await reobserveEvolutionFactConflict({ ...f.options, observer })).record.decision).toMatchObject(
			{ status: "error", reason: "Reobservation requires one successful, uncancelled native tool run." },
		);
	});

	it("does not publish a correction if new observations arrive while the query is pending", async () => {
		const f = await fixture();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const observer: EvolutionFactReobserver = {
			...f.observer,
			observe: async (input) => {
				started.resolve();
				await release.promise;
				return f.observer.observe(input);
			},
		};
		const pending = reobserveEvolutionFactConflict({ ...f.options, observer });
		await started.promise;
		try {
			f.setLimit(150);
			const added = await runEvolutionFactTask(f.source, "concurrent source");
			saveEvolutionFact(f.project.scope, added.fact, added.source);
			f.setLimit(100);
		} finally {
			release.resolve();
		}
		const result = completed(await pending);
		expect(result.record.decision.status).toBe("rejected");
		expect(result.record.savedObservationId).toBeNull();
		expect(listEvolutionFacts(f.project.scope)).toHaveLength(3);
		expect(retrieveEvolutionFacts(f.recall).selected).toEqual([]);
	});

	it("reserves one query per conflict across concurrent callers", async () => {
		const f = await fixture();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const observer: EvolutionFactReobserver = {
			...f.observer,
			observe: async (input) => {
				started.resolve();
				await release.promise;
				return f.observer.observe(input);
			},
		};
		const first = reobserveEvolutionFactConflict({ ...f.options, observer });
		await started.promise;
		try {
			expect((await reobserveEvolutionFactConflict(f.options)).status).toBe("reserved");
		} finally {
			release.resolve();
			await first;
		}
		expect(f.getCalls()).toBe(1);
	});

	it("records a query error and never silently retries the same conflict version", async () => {
		const f = await fixture();
		let calls = 0;
		const observer: EvolutionFactReobserver = {
			...f.observer,
			observe: async () => {
				calls++;
				throw new Error("Service unavailable.");
			},
		};
		const first = completed(await reobserveEvolutionFactConflict({ ...f.options, observer }));
		expect(first.record.decision).toEqual({ status: "error", reason: "Service unavailable." });
		expect((await reobserveEvolutionFactConflict({ ...f.options, observer })).status).toBe("existing");
		expect(calls).toBe(1);
	});

	it("aborts a pending query without publishing a new observation", async () => {
		const f = await fixture();
		const controller = new AbortController();
		const observer: EvolutionFactReobserver = {
			...f.observer,
			observe: async (input) => {
				controller.abort(new Error("Cancelled reobservation."));
				return f.observer.observe(input);
			},
		};
		const result = completed(
			await reobserveEvolutionFactConflict({ ...f.options, observer, signal: controller.signal }),
		);
		expect(result.record.decision.status).toBe("error");
		expect(f.getCalls()).toBe(0);
		expect(listEvolutionFacts(f.project.scope)).toHaveLength(2);
	});

	it.each(["representative", "reserved probe"] as const)("rejects an edited correction %s on read", async (field) => {
		const f = await fixture();
		const result = completed(await reobserveEvolutionFactConflict(f.options));
		const records = listEvolutionFacts(f.project.scope);
		const correction = readEvolutionFactCorrection(f.project.scope, f.observer.key, records);
		if (!correction) throw new Error("Expected a correction.");
		if (field === "representative") {
			const file = join(
				f.project.root,
				".pi",
				"evolution",
				"corrections",
				readdirSync(join(f.project.root, ".pi", "evolution", "corrections"))[0],
				`${correction.id}.json`,
			);
			writeFileSync(file, JSON.stringify({ ...correction, representativeId: f.first.record.id }));
		} else {
			const file = join(dirname(result.resultFile), `${result.record.baseVersionId}.attempt.json`);
			writeFileSync(file, readFileSync(file, "utf8").replace(result.record.probeId, "edited-probe"));
		}
		expect(() => readEvolutionFactCorrection(f.project.scope, f.observer.key, records)).toThrow();
		expect(retrieveEvolutionFacts(f.recall).issues).toMatchObject([{ kind: "knowledge-unavailable" }]);
		expect(retrieveEvolutionFacts(f.recall).selected).toEqual([]);
	});

	it("stops using the correction after its fresh source has changed", async () => {
		const f = await fixture();
		const result = completed(await reobserveEvolutionFactConflict(f.options));
		const fresh = listEvolutionFacts(f.project.scope).find(
			(record) => record.id === result.record.savedObservationId,
		);
		if (!fresh) throw new Error("Expected a fresh observation.");
		writeFileSync(
			fresh.source.sessionFile,
			readFileSync(fresh.source.sessionFile, "utf8").replace("fresh read-only limit query", "edited probe prompt"),
		);
		expect(retrieveEvolutionFacts(f.recall).selected).toEqual([]);
	});

	it("does not carry a correction across an expanded observation set", async () => {
		const f = await fixture();
		await reobserveEvolutionFactConflict(f.options);
		const added = await runEvolutionFactTask(f.source, "later independent observation");
		saveEvolutionFact(f.project.scope, added.fact, added.source);
		expect(
			readEvolutionFactCorrection(f.project.scope, f.observer.key, listEvolutionFacts(f.project.scope)),
		).toBeNull();
		expect(retrieveEvolutionFacts(f.recall).selected).toEqual([]);
	});

	it("rejects ambiguous host registration for the same fact key", async () => {
		const f = await fixture();
		expect(() => new EvolutionFactQueue(() => {}, [f.observer, { ...f.observer, id: "another-policy" }])).toThrow(
			"Only one reobserver",
		);
		expect(f.getCalls()).toBe(0);
	});

	it.each([false, true])(
		"automatically reobserves after extraction only with a registered host policy: %s",
		async (registered) => {
			const f = await fixture();
			const failures: EvolutionFactQueueFailure[] = [];
			const learning = createEvolutionFactLearning({
				...f.knowledgeOptions,
				reobservers: registered ? [f.observer] : [],
				onError: (failure) => failures.push(failure),
			});
			learners.push(learning);
			const recipient = await f.project.createSource([evolutionRunTrace, learning.extension], () => 100);
			f.project.learner.setResponses([
				() => fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [latestEvolutionFact(recipient)] })),
			]);
			await runEvolutionFactTask(recipient, "main task observes changed service");
			await learning.queue.waitForIdle();
			expect(recipient.session.getLastAssistantText()).toBe("Completed main task observes changed service.");
			expect(f.project.learner.faux.state.callCount).toBe(1);
			expect(f.getCalls()).toBe(registered ? 1 : 0);
			expect(listEvolutionFacts(f.project.scope)).toHaveLength(registered ? 4 : 3);
			const queueDir = join(f.project.root, ".pi", "evolution", "queue");
			expect(readdirSync(queueDir).filter((file) => file.endsWith(".json"))).toHaveLength(1);
			const seen: string[] = [];
			recipient.setResponses([
				(context) => {
					seen.push(context.messages.map(getMessageText).join("\n"));
					return fauxAssistantMessage("done");
				},
			]);
			await recipient.session.prompt("export batch size");
			expect(seen[0].includes('"value":100')).toBe(registered);
			expect(failures).toEqual([]);
		},
	);

	it("aborts a reobservation when its owning learning queue closes", async () => {
		const f = await fixture();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		const observer: EvolutionFactReobserver = {
			...f.observer,
			observe: async (input) => {
				signal = input.signal;
				started.resolve();
				await release.promise;
				return f.observer.observe(input);
			},
		};
		const failures: EvolutionFactQueueFailure[] = [];
		const learning = createEvolutionFactLearning({
			...f.knowledgeOptions,
			reobservers: [observer],
			onError: (failure) => failures.push(failure),
		});
		learners.push(learning);
		const recipient = await f.project.createSource([evolutionRunTrace, learning.extension], () => 100);
		f.project.learner.setResponses([
			() => fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [latestEvolutionFact(recipient)] })),
		]);
		await runEvolutionFactTask(recipient, "main task before closing reobservation");
		await started.promise;
		const closing = learning.queue.close();
		try {
			expect(signal?.aborted).toBe(true);
		} finally {
			release.resolve();
			await closing;
		}
		expect(f.getCalls()).toBe(0);
		expect(listEvolutionFacts(f.project.scope)).toHaveLength(3);
		expect(recipient.session.getLastAssistantText()).toBe("Completed main task before closing reobservation.");
		expect(failures).toEqual([]);
	});
});
