/** Checks immutable knowledge versions, same-value merging, conservative conflicts, and background recall. */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import {
	consolidateEvolutionFactKey,
	type EvolutionFactKnowledgeResult,
	evolutionFactKnowledgeBudget,
	readEvolutionFactKnowledge,
} from "../../../../.pi/lib/evolution/fact-knowledge.ts";
import { createEvolutionFactLearning } from "../../../../.pi/lib/evolution/fact-learning.ts";
import { type EvolutionFactQueueFailure, readEvolutionFactJob } from "../../../../.pi/lib/evolution/fact-queue.ts";
import { retrieveEvolutionFacts } from "../../../../.pi/lib/evolution/fact-retriever.ts";
import { listEvolutionFacts, saveEvolutionFact } from "../../../../.pi/lib/evolution/fact-store.ts";
import { createEvolutionFactProject, latestEvolutionFact, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";
import { getMessageText } from "./harness.ts";

describe("evolution fact knowledge", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
	const learners: ReturnType<typeof createEvolutionFactLearning>[] = [];

	afterEach(async () => {
		for (const learning of learners.splice(0)) await learning.queue.close();
		while (projects.length > 0) projects.pop()?.cleanup();
	});

	async function fixture() {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const source = await project.createSource();
		const firstRun = await runEvolutionFactTask(source, "first observation");
		const secondRun = await runEvolutionFactTask(source, "second observation");
		const first = saveEvolutionFact(project.scope, firstRun.fact, firstRun.source);
		const second = saveEvolutionFact(
			project.scope,
			{
				...secondRun.fact,
				statement: "The current service reports a batch size maximum of 200.",
			},
			secondRun.source,
		);
		return {
			project,
			source,
			firstRun,
			secondRun,
			first,
			second,
			options: {
				scope: project.scope,
				key: first.record.fact.key,
				modelRuntime: project.learner.session.modelRuntime,
				model: project.learner.getModel(),
			},
			recall: { scope: project.scope, query: "export batch size", toolNames: ["start_export"] },
		};
	}

	function completed(result: EvolutionFactKnowledgeResult) {
		if (result.status !== "completed" && result.status !== "existing")
			throw new Error("Expected a completed knowledge result.");
		return result;
	}

	it("leaves an empty key untouched and makes no model request", async () => {
		const f = await fixture();
		expect(await consolidateEvolutionFactKey({ ...f.options, key: "unseen.key" })).toEqual({ status: "empty" });
		expect(existsSync(join(f.project.root, ".pi", "evolution", "knowledge"))).toBe(false);
		expect(f.project.learner.faux.state.callCount).toBe(0);
	});

	it("merges identical independent observations without a model and preserves original bytes and all source IDs", async () => {
		const f = await fixture();
		// A separate key isolates the exact-match path from the paraphrases created by fixture().
		const key = "start_export.batchSize.exact";
		const first = saveEvolutionFact(f.project.scope, { ...f.firstRun.fact, key }, f.firstRun.source);
		const second = saveEvolutionFact(f.project.scope, { ...f.secondRun.fact, key }, f.secondRun.source);
		const bytes = readFileSync(first.filePath, "utf8");
		const result = completed(await consolidateEvolutionFactKey({ ...f.options, key }));
		expect(result.revision).toMatchObject({
			method: "exact",
			decision: { status: "merged" },
			status: "candidate",
			effectiveness: "unmeasured",
		});
		expect(result.revision.observations.map((item) => item.id)).toEqual([first.record.id, second.record.id].sort());
		expect(f.project.learner.faux.state.callCount).toBe(0);
		expect(readFileSync(first.filePath, "utf8")).toBe(bytes);
		expect(readEvolutionFactKnowledge(f.project.scope, key, [second.record, first.record])).toEqual(result.revision);
		const again = completed(await consolidateEvolutionFactKey({ ...f.options, key }));
		expect(again.status).toBe("existing");
		expect(again.revision.createdAt).toBe(result.revision.createdAt);
	});

	it("compares complete tool evidence once, chooses an existing same-value representative, and recalls its version", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			(context) => {
				expect(
					context.messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : [])),
				).toEqual([]);
				const input = context.messages.map(getMessageText).join("\n");
				expect(input).toContain("适用条件");
				expect(input).toContain("toolCalls");
				expect(input).toContain("toolResults");
				expect(input).toContain("maxBatchSize");
				expect(input).not.toContain(f.firstRun.source.sessionFile);
				return fauxAssistantMessage(
					JSON.stringify({
						status: "merged",
						representativeId: f.second.record.id,
						reason: "Same limit and conditions, translated wording.",
					}),
				);
			},
		]);
		const result = completed(await consolidateEvolutionFactKey(f.options));
		expect(result.revision.method).toBe("model");
		expect(result.revision.decision).toMatchObject({ status: "merged", representativeId: f.second.record.id });
		const hit = retrieveEvolutionFacts(f.recall).selected[0];
		expect(hit.record.id).toBe(f.second.record.id);
		expect(hit.recordIds).toHaveLength(2);
		expect(hit.knowledge?.id).toBe(result.revision.id);
		expect(retrieveEvolutionFacts(f.recall).content).toContain(`"knowledgeVersionId":"${result.revision.id}"`);
		expect(f.project.learner.faux.state.callCount).toBe(1);
		const attempt: unknown = JSON.parse(readFileSync(result.resultFile.replace(/\.json$/, ".attempt.json"), "utf8"));
		expect(attempt).toMatchObject({
			budget: evolutionFactKnowledgeBudget,
			records: [{ id: f.first.record.id }, { id: f.second.record.id }].sort((a, b) => a.id.localeCompare(b.id)),
		});
		await consolidateEvolutionFactKey(f.options);
		expect(f.project.learner.faux.state.callCount).toBe(1);
	});

	it("keeps same-value observations unavailable when the model cannot establish equivalent conditions", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage('{"status":"conflict","reason":"The applicable export modes are unclear."}'),
		]);
		const result = completed(await consolidateEvolutionFactKey(f.options));
		expect(result.revision.decision.status).toBe("conflict");
		expect(retrieveEvolutionFacts(f.recall).selected).toEqual([]);
		expect(listEvolutionFacts(f.project.scope)).toHaveLength(2);
	});

	it("records different values as a conflict without asking a model to pick the newest or most frequent value", async () => {
		const f = await fixture();
		const third = await runEvolutionFactTask(f.source, "conflicting interpretation");
		saveEvolutionFact(f.project.scope, { ...third.fact, value: 100 }, third.source);
		const result = completed(await consolidateEvolutionFactKey(f.options));
		expect(result.revision).toMatchObject({ method: "value-conflict", decision: { status: "conflict" } });
		expect(f.project.learner.faux.state.callCount).toBe(0);
		expect(retrieveEvolutionFacts(f.recall).selected).toEqual([]);
		writeFileSync(
			result.resultFile,
			JSON.stringify({
				...result.revision,
				decision: { status: "merged", representativeId: f.first.record.id, reason: "Forged winner." },
			}),
		);
		expect(() =>
			readEvolutionFactKnowledge(f.project.scope, f.options.key, listEvolutionFacts(f.project.scope)),
		).toThrow("Different observed values cannot be merged");
	});

	it("creates a new version when a new source arrives and never uses the old comparison for the expanded set", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage(
				JSON.stringify({ status: "merged", representativeId: f.first.record.id, reason: "Same constraint." }),
			),
			fauxAssistantMessage('{"status":"conflict","reason":"New conditions are unclear."}'),
		]);
		const old = completed(await consolidateEvolutionFactKey(f.options));
		const bytes = readFileSync(old.resultFile, "utf8");
		const third = await runEvolutionFactTask(f.source, "new observation");
		saveEvolutionFact(f.project.scope, third.fact, third.source);
		expect(
			readEvolutionFactKnowledge(f.project.scope, f.options.key, listEvolutionFacts(f.project.scope)),
		).toBeNull();
		expect(retrieveEvolutionFacts(f.recall).selected).toEqual([]);
		const next = completed(await consolidateEvolutionFactKey(f.options));
		expect(next.revision.id).not.toBe(old.revision.id);
		expect(next.revision.decision.status).toBe("conflict");
		expect(readFileSync(old.resultFile, "utf8")).toBe(bytes);
	});

	it("includes proposal contents in version identity even when observation IDs and source digests are unchanged", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage(
				JSON.stringify({ status: "merged", representativeId: f.first.record.id, reason: "Same constraint." }),
			),
		]);
		await consolidateEvolutionFactKey(f.options);
		writeFileSync(
			f.second.filePath,
			JSON.stringify({
				...f.second.record,
				fact: { ...f.second.record.fact, beforeAction: "Only apply this limit to preview exports." },
			}),
		);
		expect(
			readEvolutionFactKnowledge(f.project.scope, f.options.key, listEvolutionFacts(f.project.scope)),
		).toBeNull();
		expect(retrieveEvolutionFacts(f.recall).selected).toEqual([]);
	});

	it("does not reuse a version across a different service scope", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage(
				JSON.stringify({ status: "merged", representativeId: f.first.record.id, reason: "Same constraint." }),
			),
		]);
		await consolidateEvolutionFactKey(f.options);
		const other = { ...f.project.scope, serviceId: "another-service" };
		const first = saveEvolutionFact(other, f.first.record.fact, f.first.record.source);
		const second = saveEvolutionFact(other, f.second.record.fact, f.second.record.source);
		expect(readEvolutionFactKnowledge(other, f.options.key, [first.record, second.record])).toBeNull();
		expect(retrieveEvolutionFacts({ ...f.recall, scope: other }).selected).toEqual([]);
	});

	it.each([
		["invalid JSON", "not JSON"],
		[
			"unknown representative",
			JSON.stringify({ status: "merged", representativeId: "0".repeat(64), reason: "Invented source." }),
		],
		[
			"rewritten fact",
			JSON.stringify({
				status: "merged",
				representativeId: "0".repeat(64),
				reason: "Rewrite.",
				fact: { value: 999 },
			}),
		],
		["validation upgrade", JSON.stringify({ status: "verified", reason: "Unsupported upgrade." })],
	])("rejects %s and retains its raw response without a repair request", async (_label, text) => {
		const f = await fixture();
		f.project.learner.setResponses([fauxAssistantMessage(text)]);
		const result = completed(await consolidateEvolutionFactKey(f.options));
		expect(result.revision.decision.status).toBe("rejected");
		expect(result.revision.response).toMatchObject({ content: [{ type: "text", text }] });
		expect(retrieveEvolutionFacts(f.recall).selected).toEqual([]);
		await consolidateEvolutionFactKey(f.options);
		expect(f.project.learner.faux.state.callCount).toBe(1);
	});

	it.each(["length", "toolUse", "error", "aborted"] as const)("does not accept a %s response", async (stopReason) => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage('{"status":"conflict","reason":"Unclear."}', { stopReason }),
		]);
		const result = completed(await consolidateEvolutionFactKey(f.options));
		expect(result.revision.decision.status).toBe(["error", "aborted"].includes(stopReason) ? "error" : "rejected");
	});

	it("rejects tool calls even when the response otherwise says stop", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage([fauxToolCall("get_export_limits", {})], { stopReason: "stop" }),
		]);
		expect(completed(await consolidateEvolutionFactKey(f.options)).revision.decision.status).toBe("rejected");
	});

	it("rejects a comparison if another source is saved during the model request", async () => {
		const f = await fixture();
		const third = await runEvolutionFactTask(f.source, "prepared source");
		f.project.learner.setResponses([
			() => {
				saveEvolutionFact(f.project.scope, third.fact, third.source);
				return fauxAssistantMessage(
					JSON.stringify({ status: "merged", representativeId: f.first.record.id, reason: "Old snapshot." }),
				);
			},
		]);
		const result = completed(await consolidateEvolutionFactKey(f.options));
		expect(result.revision.decision).toMatchObject({
			status: "rejected",
			reason: "The observation set changed during knowledge consolidation.",
		});
		expect(retrieveEvolutionFacts(f.recall).selected).toEqual([]);
	});

	it("retains a failed comparison if the source is edited during its request", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			() => {
				writeFileSync(
					f.firstRun.source.sessionFile,
					readFileSync(f.firstRun.source.sessionFile, "utf8").replace("first observation", "edited observation"),
				);
				return fauxAssistantMessage(
					JSON.stringify({ status: "merged", representativeId: f.first.record.id, reason: "Old source." }),
				);
			},
		]);
		expect(completed(await consolidateEvolutionFactKey(f.options)).revision.decision.status).toBe("error");
	});

	it("exclusively reserves the evidence set before requesting a model across concurrent callers", async () => {
		const f = await fixture();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		f.project.learner.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage(
					JSON.stringify({ status: "merged", representativeId: f.first.record.id, reason: "Same constraint." }),
				);
			},
		]);
		const first = consolidateEvolutionFactKey(f.options);
		await started.promise;
		try {
			expect((await consolidateEvolutionFactKey(f.options)).status).toBe("reserved");
			expect(f.project.learner.faux.state.callCount).toBe(1);
		} finally {
			release.resolve();
			await first;
		}
		expect((await consolidateEvolutionFactKey(f.options)).status).toBe("existing");
		expect(f.project.learner.faux.state.callCount).toBe(1);
	});

	it("stops an aborted comparison and does not replay the same attempt", async () => {
		const f = await fixture();
		const controller = new AbortController();
		f.project.learner.setResponses([
			() => {
				controller.abort(new Error("Stopped comparison."));
				return fauxAssistantMessage('{"status":"conflict","reason":"Unclear."}');
			},
		]);
		const result = completed(await consolidateEvolutionFactKey({ ...f.options, signal: controller.signal }));
		expect(result.revision.decision.status).toBe("error");
		await consolidateEvolutionFactKey(f.options);
		expect(f.project.learner.faux.state.callCount).toBe(1);
	});

	it("does not request a model when the complete comparison input exceeds its budget", async () => {
		const f = await fixture();
		writeFileSync(
			f.second.filePath,
			JSON.stringify({ ...f.second.record, fact: { ...f.second.record.fact, statement: "export ".repeat(5000) } }),
		);
		const result = completed(await consolidateEvolutionFactKey(f.options));
		expect(result.revision.decision).toMatchObject({
			status: "rejected",
			reason: "Knowledge comparison exceeds the observation or input budget.",
		});
		expect(f.project.learner.faux.state.callCount).toBe(0);
	});

	it("does not compare a prefix when the complete observation set exceeds its count budget", async () => {
		const f = await fixture();
		for (let index = 2; index <= evolutionFactKnowledgeBudget.maxObservations; index++) {
			const run = await runEvolutionFactTask(f.source, `observation ${index}`);
			saveEvolutionFact(f.project.scope, run.fact, run.source);
		}
		const result = completed(await consolidateEvolutionFactKey(f.options));
		expect(result.revision.decision.status).toBe("rejected");
		expect(result.revision.observations).toHaveLength(evolutionFactKnowledgeBudget.maxObservations + 1);
		expect(f.project.learner.faux.state.callCount).toBe(0);
	});

	it("reports a corrupt knowledge version and leaves its fact group out of recall", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage(
				JSON.stringify({ status: "merged", representativeId: f.first.record.id, reason: "Same constraint." }),
			),
		]);
		const result = completed(await consolidateEvolutionFactKey(f.options));
		writeFileSync(result.resultFile, "broken result");
		const retrieval = retrieveEvolutionFacts(f.recall);
		expect(retrieval.selected).toEqual([]);
		expect(retrieval.issues).toMatchObject([{ kind: "knowledge-unavailable", key: f.options.key }]);
	});

	it("automatically consolidates a newly extracted paraphrase and injects its version into a later provider request", async () => {
		const f = await fixture();
		const failures: EvolutionFactQueueFailure[] = [];
		const learning = createEvolutionFactLearning({ ...f.options, onError: (failure) => failures.push(failure) });
		learners.push(learning);
		const recipient = await f.project.createSource([evolutionRunTrace, learning.extension]);
		f.project.learner.setResponses([
			() => fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [latestEvolutionFact(recipient)] })),
			() =>
				fauxAssistantMessage(
					JSON.stringify({
						status: "merged",
						representativeId: f.second.record.id,
						reason: "Same conditions and value.",
					}),
				),
		]);
		await runEvolutionFactTask(recipient, "another observation");
		await learning.queue.waitForIdle();
		const knowledge = readEvolutionFactKnowledge(f.project.scope, f.options.key, listEvolutionFacts(f.project.scope));
		expect(knowledge?.decision.status).toBe("merged");
		expect(f.project.learner.faux.state.callCount).toBe(2);
		const seen: string[] = [];
		recipient.setResponses([
			(context) => {
				seen.push(context.messages.map(getMessageText).join("\n"));
				return fauxAssistantMessage("A response using the available context.");
			},
		]);
		await recipient.session.prompt("export batch size");
		expect(seen[0]).toContain(`"knowledgeVersionId":"${knowledge?.id}"`);
		expect(seen[0]).toContain('"effectiveness":"unmeasured"');
		expect(failures).toEqual([]);
	});

	it("reports a rejected comparison while preserving saved facts, the main answer, and processing of later jobs", async () => {
		const f = await fixture();
		const failures: EvolutionFactQueueFailure[] = [];
		const learning = createEvolutionFactLearning({ ...f.options, onError: (failure) => failures.push(failure) });
		learners.push(learning);
		const source = await f.project.createSource([evolutionRunTrace, learning.extension]);
		f.project.learner.setResponses([
			() => fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [latestEvolutionFact(source)] })),
			fauxAssistantMessage("invalid comparison JSON"),
			fauxAssistantMessage('{"status":"none","reason":"No new reusable constraint."}'),
		]);
		await runEvolutionFactTask(source, "main task before comparison failure");
		await learning.queue.waitForIdle();
		expect(source.session.getLastAssistantText()).toBe("Completed main task before comparison failure.");
		expect(listEvolutionFacts(f.project.scope)).toHaveLength(3);
		expect(failures).toHaveLength(1);
		expect(failures[0].reason).toContain("Knowledge consolidation:");
		const queueDir = join(f.project.root, ".pi", "evolution", "queue");
		const file = readdirSync(queueDir).find((name) => name.endsWith(".json"));
		if (!file) throw new Error("Expected a learning job.");
		expect(readEvolutionFactJob(join(queueDir, file)).state).toMatchObject({
			status: "finished",
			extractionStatus: "saved",
		});
		await runEvolutionFactTask(source, "later main task");
		await learning.queue.waitForIdle();
		expect(source.session.getLastAssistantText()).toBe("Completed later main task.");
		expect(f.project.learner.faux.state.callCount).toBe(3);
	});

	it("aborts an active knowledge request when the learning queue closes", async () => {
		const f = await fixture();
		const failures: EvolutionFactQueueFailure[] = [];
		const learning = createEvolutionFactLearning({ ...f.options, onError: (failure) => failures.push(failure) });
		learners.push(learning);
		const source = await f.project.createSource([evolutionRunTrace, learning.extension]);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		f.project.learner.setResponses([
			() => fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [latestEvolutionFact(source)] })),
			async (_context, options) => {
				signal = options?.signal;
				started.resolve();
				await release.promise;
				return fauxAssistantMessage('{"status":"conflict","reason":"Comparison stopped."}');
			},
		]);
		await runEvolutionFactTask(source, "main task before shutdown");
		await started.promise;
		const closing = learning.queue.close();
		try {
			expect(signal?.aborted).toBe(true);
		} finally {
			release.resolve();
			await closing;
		}
		const knowledge = readEvolutionFactKnowledge(f.project.scope, f.options.key, listEvolutionFacts(f.project.scope));
		expect(knowledge?.decision.status).toBe("error");
		expect(source.session.getLastAssistantText()).toBe("Completed main task before shutdown.");
		expect(f.project.learner.faux.state.callCount).toBe(2);
		expect(failures).toEqual([]);
	});
});
