/** Verifies safe queued recovery, explicit ambiguous retries, and immutable failed-stage retry histories. */

import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	type EvolutionFactReobserver,
	readEvolutionFactCorrection,
	reobserveEvolutionFactConflict,
} from "../../../../.pi/lib/evolution/fact-correction.ts";
import {
	consolidateEvolutionFactKey,
	readEvolutionFactKnowledge,
} from "../../../../.pi/lib/evolution/fact-knowledge.ts";
import { EvolutionFactQueue, readEvolutionFactJob } from "../../../../.pi/lib/evolution/fact-queue.ts";
import { listEvolutionFacts, saveEvolutionFact } from "../../../../.pi/lib/evolution/fact-store.ts";
import { createEvolutionFactProject, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";

describe("evolution recovery", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
	const queues: EvolutionFactQueue[] = [];
	afterEach(async () => {
		for (const queue of queues.splice(0)) await queue.close();
		while (projects.length) projects.pop()?.cleanup();
	});
	async function fixture() {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const source = await project.createSource();
		const run = await runEvolutionFactTask(source, "original source");
		const options = {
			scope: project.scope,
			source: run.source,
			modelRuntime: project.learner.session.modelRuntime,
			model: project.learner.getModel(),
		};
		const queue = new EvolutionFactQueue(() => {});
		queues.push(queue);
		return {
			project,
			source,
			run,
			options,
			queue,
			createQueue: () => {
				const next = new EvolutionFactQueue(() => {});
				queues.push(next);
				return next;
			},
		};
	}
	it("recovers a never-started persisted attempt and grants only one execution claim across recovering queues", async () => {
		const f = await fixture();
		const item = f.queue.enqueue(f.options);
		if (item.status === "closed") throw new Error("Expected queue.");
		await f.queue.close();
		// Crash fixture: keep the exclusive queued record and remove only this owned attempt's state snapshots.
		rmSync(join(`${item.jobFile}.states`, "terminal.json"));
		rmSync(join(`${item.jobFile}.states`, "running.json"));
		f.project.learner.setResponses([fauxAssistantMessage('{"status":"none","reason":"No new memory."}')]);
		const first = f.createQueue();
		const second = f.createQueue();
		expect(first.recover(f.options).recovered).toEqual([item.job.id]);
		second.recover(f.options);
		await Promise.all([first.waitForIdle(), second.waitForIdle()]);
		expect(f.project.learner.faux.state.callCount).toBe(1);
		expect(readEvolutionFactJob(item.jobFile).state.status).toBe("finished");
	});
	it("does not replay a running record and requires explicit acknowledgement for its child attempt", async () => {
		const f = await fixture();
		const item = f.queue.enqueue(f.options);
		if (item.status === "closed") throw new Error("Expected queue.");
		await f.queue.close();
		rmSync(join(`${item.jobFile}.states`, "terminal.json"));
		const bytes = readFileSync(item.jobFile, "utf8");
		const next = f.createQueue();
		expect(next.recover(f.options).recovered).toEqual([]);
		expect(() =>
			next.retry(item.job.id, f.options, { kind: "terminal", reason: "Retry after inspecting the process." }),
		).toThrow("ambiguous-request acknowledgement");
		f.project.learner.setResponses([
			fauxAssistantMessage('{"status":"none","reason":"Explicit acknowledged retry."}'),
		]);
		const child = next.retry(item.job.id, f.options, {
			kind: "ambiguous",
			reason: "The original process is gone; duplicate billing risk is acknowledged.",
		});
		expect(child.status).toBe("queued");
		expect(
			next.retry(item.job.id, f.options, { kind: "ambiguous", reason: "Duplicate operator request." }).status,
		).toBe("existing");
		await next.waitForIdle();
		expect(f.project.learner.faux.state.callCount).toBe(1);
		expect(readFileSync(item.jobFile, "utf8")).toBe(bytes);
		expect(readEvolutionFactJob(item.jobFile).state.status).toBe("running");
	});
	it("records an explicit terminal retry as a child and preserves the failed attempt", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Unavailable." }),
			fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [f.run.fact] })),
		]);
		const parent = f.queue.enqueue(f.options);
		if (parent.status === "closed") throw new Error("Expected queue.");
		await f.queue.waitForIdle();
		const before = readEvolutionFactJob(parent.jobFile);
		const child = f.queue.retry(parent.job.id, f.options, {
			kind: "terminal",
			reason: "The provider is available again.",
		});
		if (child.status === "closed") throw new Error("Expected retry.");
		await f.queue.waitForIdle();
		expect(readEvolutionFactJob(parent.jobFile)).toEqual(before);
		expect(readEvolutionFactJob(child.jobFile)).toMatchObject({
			retryOf: parent.job.id,
			state: { extractionStatus: "saved" },
		});
		expect(listEvolutionFacts(f.project.scope)).toHaveLength(1);
	});
	it("does not recover queued work with a different model descriptor", async () => {
		const f = await fixture();
		const item = f.queue.enqueue(f.options);
		if (item.status === "closed") throw new Error("Expected queue.");
		await f.queue.close();
		rmSync(join(`${item.jobFile}.states`, "terminal.json"));
		rmSync(join(`${item.jobFile}.states`, "running.json"));
		const recovery = f.createQueue().recover({ ...f.options, model: { ...f.options.model, id: "another-model" } });
		expect(recovery.recovered).toEqual([]);
		expect(recovery.skipped).toHaveLength(1);
		expect(f.project.learner.faux.state.callCount).toBe(0);
	});
	it("explicitly retries a rejected knowledge comparison and keeps its original audit bytes", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const second = await runEvolutionFactTask(f.source, "second wording");
		const saved = saveEvolutionFact(
			f.project.scope,
			{ ...second.fact, statement: "The current maximum export batch size is 200." },
			second.source,
		);
		f.project.learner.setResponses([
			fauxAssistantMessage("invalid JSON"),
			fauxAssistantMessage(
				JSON.stringify({ status: "merged", representativeId: saved.record.id, reason: "Same conditions." }),
			),
		]);
		const options = { ...f.options, key: f.run.fact.key };
		const original = await consolidateEvolutionFactKey(options);
		if (original.status !== "completed") throw new Error("Expected result.");
		const bytes = readFileSync(original.resultFile, "utf8");
		expect((await consolidateEvolutionFactKey(options)).status).toBe("existing");
		const retried = await consolidateEvolutionFactKey({ ...options, retry: true });
		if (retried.status !== "completed") throw new Error("Expected new retry result.");
		expect(retried.resultFile).not.toBe(original.resultFile);
		expect(readFileSync(original.resultFile, "utf8")).toBe(bytes);
		expect(
			readEvolutionFactKnowledge(f.project.scope, f.run.fact.key, listEvolutionFacts(f.project.scope))?.decision
				.status,
		).toBe("merged");
		expect(f.project.learner.faux.state.callCount).toBe(2);
	});
	it("explicitly retries a failed read-only observation and validates the new reserved attempt", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const secondSource = await f.project.createSource(undefined, () => 100);
		const second = await runEvolutionFactTask(secondSource, "new limit");
		saveEvolutionFact(f.project.scope, second.fact, second.source);
		await consolidateEvolutionFactKey({ ...f.options, key: f.run.fact.key });
		const probe = await f.project.createSource(undefined, () => 125);
		let failed = false;
		const observer: EvolutionFactReobserver = {
			id: "fixed-read/v1",
			key: f.run.fact.key,
			toolName: "get_export_limits",
			accepts: () => true,
			observe: async ({ toolCallId }) => {
				if (!failed) {
					failed = true;
					throw new Error("Temporary service error.");
				}
				return runEvolutionFactTask(probe, "fresh successful retry", toolCallId);
			},
		};
		const first = await reobserveEvolutionFactConflict({ scope: f.project.scope, observer });
		if (first.status !== "completed") throw new Error("Expected result.");
		const bytes = readFileSync(first.resultFile, "utf8");
		const retried = await reobserveEvolutionFactConflict({ scope: f.project.scope, observer, retry: true });
		if (retried.status !== "completed") throw new Error("Expected retry.");
		expect(retried.record.decision.status).toBe("corrected");
		expect(readFileSync(first.resultFile, "utf8")).toBe(bytes);
		expect(
			readEvolutionFactCorrection(f.project.scope, f.run.fact.key, listEvolutionFacts(f.project.scope))
				?.representativeId,
		).toBe(retried.record.savedObservationId);
	});
});
