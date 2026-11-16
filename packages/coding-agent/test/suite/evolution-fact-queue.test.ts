/** Checks exclusive queue attempts, serial extraction, cancellation, and isolation from failed learning jobs. */

import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	EvolutionFactQueue,
	type EvolutionFactQueueFailure,
	readEvolutionFactJob,
} from "../../../../.pi/lib/evolution/fact-queue.ts";
import { listEvolutionFacts } from "../../../../.pi/lib/evolution/fact-store.ts";
import { createEvolutionFactProject, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";
import { getMessageText } from "./harness.ts";

describe("evolution fact queue", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
	const queues: EvolutionFactQueue[] = [];
	const failures: EvolutionFactQueueFailure[] = [];
	const none = JSON.stringify({ status: "none", reason: "No reusable fact." });

	afterEach(async () => {
		for (const queue of queues.splice(0)) await queue.close();
		vi.restoreAllMocks();
		while (projects.length > 0) projects.pop()?.cleanup();
		failures.splice(0);
	});

	async function fixture() {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const harness = await project.createSource();
		const first = await runEvolutionFactTask(harness, "first fact task");
		const second = await runEvolutionFactTask(harness, "second fact task");
		const queue = new EvolutionFactQueue((failure) => failures.push(failure));
		queues.push(queue);
		const options = {
			scope: project.scope,
			source: first.source,
			modelRuntime: project.learner.session.modelRuntime,
			model: project.learner.getModel(),
		};
		return { project, harness, first, second, queue, options };
	}

	it("publishes queued metadata before the model starts and records the extraction result", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [f.first.fact] })),
		]);
		const item = f.queue.enqueue(f.options);
		if (item.status === "closed") throw new Error("Expected an open queue.");
		expect(item.status).toBe("queued");
		expect(readEvolutionFactJob(item.jobFile).state).toEqual({ status: "queued" });
		const claim = readFileSync(item.jobFile, "utf8");
		expect(f.project.learner.faux.state.callCount).toBe(0);
		await f.queue.waitForIdle();
		const stored = readEvolutionFactJob(item.jobFile);
		expect(readFileSync(item.jobFile, "utf8")).toBe(claim);
		expect(existsSync(join(`${item.jobFile}.states`, "running.json"))).toBe(true);
		expect(existsSync(join(`${item.jobFile}.states`, "terminal.json"))).toBe(true);
		expect(stored.state).toMatchObject({ status: "finished", extractionStatus: "saved" });
		if (stored.state.status !== "finished") throw new Error("Expected a finished attempt.");
		expect(existsSync(stored.state.resultFile)).toBe(true);
		expect(listEvolutionFacts(f.project.scope).map((record) => record.fact)).toEqual([f.first.fact]);
		expect(failures).toEqual([]);
	});

	it("deduplicates across queue instances and retains the first model and creation time", async () => {
		const f = await fixture();
		f.project.learner.setResponses([fauxAssistantMessage(none)]);
		const first = f.queue.enqueue(f.options);
		const other = new EvolutionFactQueue((failure) => failures.push(failure));
		queues.push(other);
		const duplicate = other.enqueue({ ...f.options, model: { ...f.options.model, id: "another-model" } });
		if (first.status === "closed" || duplicate.status === "closed") throw new Error("Expected open queues.");
		expect(duplicate).toEqual({ ...first, status: "existing" });
		await Promise.all([f.queue.waitForIdle(), other.waitForIdle()]);
		expect(f.project.learner.faux.state.callCount).toBe(1);
		const after = other.enqueue(f.options);
		expect(after.status).toBe("existing");
		await other.waitForIdle();
		expect(f.project.learner.faux.state.callCount).toBe(1);
	});

	it("processes two source windows in FIFO order without overlapping model requests", async () => {
		const f = await fixture();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const histories: string[] = [];
		let active = 0;
		let maximum = 0;
		const runtime = f.options.modelRuntime;
		const complete = runtime.completeSimple.bind(runtime);
		vi.spyOn(runtime, "completeSimple").mockImplementation(async (model, context, options) => {
			active++;
			maximum = Math.max(maximum, active);
			try {
				return await complete(model, context, options);
			} finally {
				active--;
			}
		});
		f.project.learner.setResponses([
			async (context) => {
				histories.push(getMessageText(context.messages[1]));
				started.resolve();
				await release.promise;
				return fauxAssistantMessage(none);
			},
			(context) => {
				histories.push(getMessageText(context.messages[1]));
				return fauxAssistantMessage(none);
			},
		]);
		f.queue.enqueue(f.options);
		await started.promise;
		f.queue.enqueue({ ...f.options, source: f.second.source });
		expect(f.project.learner.faux.state.callCount).toBe(1);
		release.resolve();
		await f.queue.waitForIdle();
		expect(maximum).toBe(1);
		expect(histories).toHaveLength(2);
		expect(histories[0]).toContain("first fact task");
		expect(histories[0]).not.toContain("second fact task");
		expect(histories[1]).toContain("second fact task");
		expect(histories[1]).not.toContain("first fact task");
	});

	it("records a failed extraction and continues with the next queued run", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider unavailable." }),
			fauxAssistantMessage(none),
		]);
		const first = f.queue.enqueue(f.options);
		const second = f.queue.enqueue({ ...f.options, source: f.second.source });
		if (first.status === "closed" || second.status === "closed") throw new Error("Expected open queue.");
		await f.queue.waitForIdle();
		expect(readEvolutionFactJob(first.jobFile).state).toMatchObject({
			status: "finished",
			extractionStatus: "error",
		});
		expect(readEvolutionFactJob(second.jobFile).state).toMatchObject({
			status: "finished",
			extractionStatus: "none",
		});
		expect(failures).toEqual([{ jobFile: first.jobFile, reason: "Provider unavailable." }]);
	});

	it("does not request a model for a source changed while queued", async () => {
		const f = await fixture();
		const item = f.queue.enqueue(f.options);
		if (item.status === "closed") throw new Error("Expected open queue.");
		const original = readFileSync(f.first.source.sessionFile, "utf8");
		writeFileSync(f.first.source.sessionFile, original.replace("first fact task", "changed fact task"));
		await f.queue.waitForIdle();
		expect(f.project.learner.faux.state.callCount).toBe(0);
		expect(readEvolutionFactJob(item.jobFile).state).toMatchObject({
			status: "error",
			reason: "The queued source run changed before fact extraction.",
		});
		expect(failures).toHaveLength(1);
	});

	it("cancels pending work and refuses new jobs when closed before the worker starts", async () => {
		const f = await fixture();
		const first = f.queue.enqueue(f.options);
		const second = f.queue.enqueue({ ...f.options, source: f.second.source });
		if (first.status === "closed" || second.status === "closed") throw new Error("Expected open queue.");
		await f.queue.close();
		expect(readEvolutionFactJob(first.jobFile).state.status).toBe("cancelled");
		expect(readEvolutionFactJob(second.jobFile).state.status).toBe("cancelled");
		expect(f.queue.enqueue(f.options)).toEqual({ status: "closed" });
		expect(f.project.learner.faux.state.callCount).toBe(0);
		expect(existsSync(join(f.project.root, ".pi", "evolution", "facts"))).toBe(false);
	});

	it("aborts active extraction and never starts the next queued request during close", async () => {
		const f = await fixture();
		const started = Promise.withResolvers<void>();
		f.project.learner.setResponses([
			async (_context, options) => {
				const signal = options?.signal;
				if (!signal) throw new Error("Expected cancellation signal.");
				const stopped = new Promise<void>((resolve) =>
					signal.addEventListener("abort", () => resolve(), { once: true }),
				);
				started.resolve();
				await stopped;
				return fauxAssistantMessage(none);
			},
		]);
		const first = f.queue.enqueue(f.options);
		const second = f.queue.enqueue({ ...f.options, source: f.second.source });
		if (first.status === "closed" || second.status === "closed") throw new Error("Expected open queue.");
		await started.promise;
		await f.queue.close();
		expect(f.project.learner.faux.state.callCount).toBe(1);
		expect(readEvolutionFactJob(first.jobFile).state).toMatchObject({
			status: "finished",
			extractionStatus: "error",
		});
		expect(readEvolutionFactJob(second.jobFile).state.status).toBe("cancelled");
		expect(listEvolutionFacts(f.project.scope)).toEqual([]);
		expect(failures).toEqual([]);
	});

	it("rejects a changed existing job instead of overwriting or replaying it", async () => {
		const f = await fixture();
		f.project.learner.setResponses([fauxAssistantMessage(none)]);
		const item = f.queue.enqueue(f.options);
		if (item.status === "closed") throw new Error("Expected open queue.");
		await f.queue.waitForIdle();
		const changed = JSON.stringify({ ...readEvolutionFactJob(item.jobFile), version: 2 });
		writeFileSync(item.jobFile, changed);
		expect(() => f.queue.enqueue(f.options)).toThrow("version 1 fact-learning job");
		expect(readFileSync(item.jobFile, "utf8")).toBe(changed);
		expect(f.project.learner.faux.state.callCount).toBe(1);
	});

	it("rejects a terminal snapshot whose metadata no longer matches the immutable claim", async () => {
		const f = await fixture();
		f.project.learner.setResponses([fauxAssistantMessage(none)]);
		const item = f.queue.enqueue(f.options);
		if (item.status === "closed") throw new Error("Expected open queue.");
		await f.queue.waitForIdle();
		const finished = readEvolutionFactJob(item.jobFile);
		writeFileSync(
			join(`${item.jobFile}.states`, "terminal.json"),
			JSON.stringify({ ...finished, sourceDigest: "0".repeat(64) }),
		);
		expect(() => readEvolutionFactJob(item.jobFile)).toThrow("snapshot must match its original attempt");
	});

	it("allows only one model request across two independent Node processes claiming the same run", async () => {
		const f = await fixture();
		const input = join(f.project.root, "queue-input.json");
		writeFileSync(input, JSON.stringify({ scope: f.project.scope, source: f.first.source }));
		const script = fileURLToPath(new URL("./fixtures/enqueue-evolution-fact.ts", import.meta.url));
		const runNode = promisify(execFile);
		const outputs = await Promise.all([
			runNode(process.execPath, [script, input], { timeout: 30_000 }),
			runNode(process.execPath, [script, input], { timeout: 30_000 }),
		]);
		const schema = Type.Object({
			status: Type.Union([Type.Literal("queued"), Type.Literal("existing")]),
			calls: Type.Integer({ minimum: 0 }),
		});
		const results = outputs.map(({ stdout }) => {
			const decoded: unknown = JSON.parse(stdout);
			if (!Check(schema, decoded)) throw new Error("Invalid queue process output.");
			return decoded;
		});
		expect(results.map((result) => result.status).sort()).toEqual(["existing", "queued"]);
		expect(results.reduce((count, result) => count + result.calls, 0)).toBe(1);
	}, 40_000);
});
