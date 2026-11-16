/** Exercises automatic learning through the real recorder, event bus, queue, and faux extraction provider. */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { createEvolutionFactLearning } from "../../../../.pi/lib/evolution/fact-learning.ts";
import { type EvolutionFactQueueFailure, readEvolutionFactJob } from "../../../../.pi/lib/evolution/fact-queue.ts";
import { listEvolutionFacts, readEvolutionFactRun } from "../../../../.pi/lib/evolution/fact-store.ts";
import {
	type EvolutionRunRecorded,
	evolutionRunRecordedChannel,
	evolutionRunRecordedSchema,
} from "../../../../.pi/lib/evolution/run-recorded-event.ts";
import { createEvolutionFactProject, latestEvolutionFact, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";

describe("evolution fact learning", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];
	const learners: ReturnType<typeof createEvolutionFactLearning>[] = [];
	const none = JSON.stringify({ status: "none", reason: "No reusable fact." });

	afterEach(async () => {
		for (const learner of learners.splice(0)) await learner.queue.close();
		while (projects.length > 0) projects.pop()?.cleanup();
	});

	async function fixture(order: "learning-first" | "trace-first" = "trace-first", extra: InlineExtension[] = []) {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const failures: EvolutionFactQueueFailure[] = [];
		const learning = createEvolutionFactLearning({
			scope: project.scope,
			modelRuntime: project.learner.session.modelRuntime,
			model: project.learner.getModel(),
			onError: (failure) => failures.push(failure),
		});
		learners.push(learning);
		const notifications: EvolutionRunRecorded[] = [];
		let send: (data: unknown) => void = () => {
			throw new Error("Event bus has not been initialized.");
		};
		const observer: InlineExtension = (pi) => {
			send = (data) => pi.events.emit(evolutionRunRecordedChannel, data);
			pi.events.on(evolutionRunRecordedChannel, (data) => {
				if (!Check(evolutionRunRecordedSchema, data)) return;
				// The notification must point to bytes already on disk, not a future append.
				const run = readEvolutionFactRun(project.scope, data.source);
				if (run.entries.at(-1)?.id !== data.source.sourceSummaryEntryId)
					throw new Error("Summary was not persisted before notification.");
				notifications.push(data);
			});
		};
		const pair =
			order === "learning-first" ? [learning.extension, evolutionRunTrace] : [evolutionRunTrace, learning.extension];
		const source = await project.createSource([observer, ...pair, ...extra]);
		return { project, learning, source, notifications, failures, send: (data: unknown) => send(data) };
	}

	it.each(["learning-first", "trace-first"] as const)(
		"automatically extracts from a persisted tool run with %s registration",
		async (order) => {
			const f = await fixture(order);
			f.project.learner.setResponses([
				() => fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [latestEvolutionFact(f.source)] })),
			]);
			const task = await runEvolutionFactTask(f.source, "read export limits");
			await f.learning.queue.waitForIdle();
			expect(f.notifications).toHaveLength(1);
			expect(f.notifications[0].source.sourceSummaryEntryId).toBe(task.source.sourceSummaryEntryId);
			expect(listEvolutionFacts(f.project.scope).map((record) => record.fact)).toEqual([task.fact]);
			expect(f.project.learner.faux.state.callCount).toBe(1);
			expect(f.source.eventsOfType("agent_settled")).toHaveLength(1);
			expect(f.failures).toEqual([]);
		},
	);

	it("hands off the recorder's own summary even if a session subscriber immediately appends another entry", async () => {
		const f = await fixture();
		f.project.learner.setResponses([fauxAssistantMessage(none)]);
		f.source.session.subscribe((event) => {
			if (
				event.type === "entry_appended" &&
				event.entry.type === "custom" &&
				event.entry.customType === "evolution-run"
			) {
				f.source.sessionManager.appendCustomEntry("after-summary-note", { note: "subscriber metadata" });
			}
		});
		const task = await runEvolutionFactTask(f.source, "source with subscriber");
		await f.learning.queue.waitForIdle();
		expect(f.notifications).toHaveLength(1);
		expect(f.notifications[0].source.sourceSummaryEntryId).toBe(task.source.sourceSummaryEntryId);
		expect(f.project.learner.faux.state.callCount).toBe(1);
		expect(f.failures).toEqual([]);
	});

	it("allows a second main task to finish while the first learning request is blocked and never learns from learning", async () => {
		const f = await fixture();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		f.project.learner.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage(none);
			},
			fauxAssistantMessage(none),
		]);
		await runEvolutionFactTask(f.source, "first main task");
		await started.promise;
		await runEvolutionFactTask(f.source, "second main task");
		expect(f.source.session.getLastAssistantText()).toBe("Completed second main task.");
		expect(f.project.learner.faux.state.callCount).toBe(1);
		release.resolve();
		await f.learning.queue.waitForIdle();
		expect(f.project.learner.faux.state.callCount).toBe(2);
		expect(f.source.eventsOfType("agent_settled")).toHaveLength(2);
		expect(f.notifications).toHaveLength(2);
	});

	it("reuses a completed attempt when the same notification is delivered again", async () => {
		const f = await fixture();
		f.project.learner.setResponses([fauxAssistantMessage(none)]);
		await runEvolutionFactTask(f.source, "one task");
		await f.learning.queue.waitForIdle();
		f.send(f.notifications[0]);
		await f.learning.queue.waitForIdle();
		expect(f.project.learner.faux.state.callCount).toBe(1);
		expect(
			readdirSync(join(f.project.root, ".pi", "evolution", "queue")).filter((file) => file.endsWith(".json")),
		).toHaveLength(1);
	});

	it("records learning failure while preserving the main task result and processing a later task", async () => {
		const f = await fixture();
		f.project.learner.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Learning failed." }),
			fauxAssistantMessage(none),
		]);
		await runEvolutionFactTask(f.source, "successful main task");
		await f.learning.queue.waitForIdle();
		expect(f.source.session.getLastAssistantText()).toBe("Completed successful main task.");
		expect(f.failures).toHaveLength(1);
		await runEvolutionFactTask(f.source, "later main task");
		await f.learning.queue.waitForIdle();
		expect(f.project.learner.faux.state.callCount).toBe(2);
		expect(f.source.session.getLastAssistantText()).toBe("Completed later main task.");
	});

	it("rejects malformed event-bus input before any model request or queue write", async () => {
		const f = await fixture();
		f.send({ source: "invented", aborted: false, toolCallCount: 1 });
		await f.learning.queue.waitForIdle();
		expect(f.failures).toEqual([{ jobFile: null, reason: "Invalid evolution run-recorded notification." }]);
		expect(f.project.learner.faux.state.callCount).toBe(0);
		expect(existsSync(join(f.project.root, ".pi", "evolution"))).toBe(false);
	});

	it("skips runs without tool calls", async () => {
		const f = await fixture();
		f.source.setResponses([fauxAssistantMessage("A plain answer.")]);
		await f.source.session.prompt("answer without tools");
		await f.learning.queue.waitForIdle();
		expect(f.notifications).toHaveLength(1);
		expect(f.notifications[0].toolCallCount).toBe(0);
		expect(f.project.learner.faux.state.callCount).toBe(0);
	});

	it("skips an aborted main run even after it has received a tool result", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const f = await fixture("trace-first", [
			(pi) => {
				pi.on("agent_before_settle", async () => {
					started.resolve();
					await release.promise;
				});
			},
		]);
		const task = runEvolutionFactTask(f.source, "cancel this run");
		await started.promise;
		const abort = f.source.session.abort();
		release.resolve();
		await Promise.all([task, abort]);
		await f.learning.queue.waitForIdle();
		expect(f.notifications).toHaveLength(1);
		expect(f.notifications[0].aborted).toBe(true);
		expect(f.project.learner.faux.state.callCount).toBe(0);
	});

	it("unsubscribes and closes the queue when the extension receives session shutdown", async () => {
		const f = await fixture();
		f.project.learner.setResponses([fauxAssistantMessage(none)]);
		await runEvolutionFactTask(f.source, "before reload");
		await f.learning.queue.waitForIdle();
		const runner = f.source.session.extensionRunner;
		if (!runner) throw new Error("Expected bound extensions.");
		await runner.emit({ type: "session_shutdown", reason: "reload" });
		f.send(f.notifications[0]);
		await f.learning.queue.waitForIdle();
		expect(f.project.learner.faux.state.callCount).toBe(1);
		const files = readdirSync(join(f.project.root, ".pi", "evolution", "queue")).filter((file) =>
			file.endsWith(".json"),
		);
		expect(files).toHaveLength(1);
		expect(readEvolutionFactJob(join(f.project.root, ".pi", "evolution", "queue", files[0])).state.status).toBe(
			"finished",
		);
		expect(readFileSync(f.notifications[0].source.sessionFile, "utf8")).toContain("evolution-run");
	});

	it("creates a fresh queue when the same extension factory is registered after reload", async () => {
		const f = await fixture();
		f.project.learner.setResponses([fauxAssistantMessage(none), fauxAssistantMessage(none)]);
		await runEvolutionFactTask(f.source, "before re-registration");
		await f.learning.queue.waitForIdle();
		const oldQueue = f.learning.queue;
		const runner = f.source.session.extensionRunner;
		if (!runner) throw new Error("Expected bound extensions.");
		await runner.emit({ type: "session_shutdown", reason: "reload" });
		const replacement = await f.project.createSource([f.learning.extension, evolutionRunTrace]);
		await runEvolutionFactTask(replacement, "after re-registration");
		await f.learning.queue.waitForIdle();
		expect(f.learning.queue).not.toBe(oldQueue);
		expect(f.project.learner.faux.state.callCount).toBe(2);
		expect(f.failures).toEqual([]);
	});
});
