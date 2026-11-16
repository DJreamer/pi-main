/** Connects recorded-run notifications to an explicitly scoped background fact-learning queue. */

import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { createEvolutionFactContext } from "./fact-context.ts";
import type { EvolutionFactReobserver } from "./fact-correction.ts";
import type { EvolutionFactExtractionOptions } from "./fact-extractor.ts";
import { EvolutionFactQueue, type EvolutionFactQueueFailure } from "./fact-queue.ts";
import { type EvolutionFactScope, type EvolutionFactSource, readEvolutionFactRun } from "./fact-store.ts";
import { hasExplicitEvolutionPreference } from "./memory-store.ts";
import { evolutionRunRecordedChannel, evolutionRunRecordedSchema } from "./run-recorded-event.ts";

export interface EvolutionFactLearningOptions {
	scope: EvolutionFactExtractionOptions["scope"];
	modelRuntime: EvolutionFactExtractionOptions["modelRuntime"];
	model: EvolutionFactExtractionOptions["model"];
	onError: (failure: EvolutionFactQueueFailure) => void;
	reobservers?: readonly EvolutionFactReobserver[];
}

/** Registers automatic learning for persisted, uncancelled tool runs and closes the queue on shutdown. */
export function createEvolutionFactLearning(options: EvolutionFactLearningOptions): {
	extension: InlineExtension;
	queue: EvolutionFactQueue;
} {
	let currentQueue = new EvolutionFactQueue(options.onError, options.reobservers);
	let registered = false;
	const extension: InlineExtension = (pi) => {
		let currentSessionId: string | null = null;
		pi.on("before_agent_start", (_event, ctx) => {
			currentSessionId = ctx.sessionManager.getSessionId();
		});
		createEvolutionFactContext({ scope: options.scope, onError: options.onError })(pi);
		if (registered) currentQueue = new EvolutionFactQueue(options.onError, options.reobservers);
		registered = true;
		// Each registration owns its queue; an old runtime's shutdown must not close its replacement.
		const queue = currentQueue;
		const unsubscribe = pi.events.on(evolutionRunRecordedChannel, (data) => {
			try {
				// Event-bus boundary: arbitrary extensions can publish unknown data on this channel.
				if (!Check(evolutionRunRecordedSchema, data))
					throw new Error("Invalid evolution run-recorded notification.");
				if (data.source.sessionId !== currentSessionId) return;
				if (data.aborted || !isEvolutionLearningRunEligible(options.scope, data.source, data.toolCallCount)) return;
				queue.enqueue({
					scope: options.scope,
					source: data.source,
					modelRuntime: options.modelRuntime,
					model: options.model,
				});
			} catch (error) {
				options.onError({ jobFile: null, reason: error instanceof Error ? error.message : String(error) });
			}
		});
		pi.on("session_start", () => {
			queue.recover({ scope: options.scope, modelRuntime: options.modelRuntime, model: options.model });
		});
		pi.on("session_shutdown", async () => {
			unsubscribe();
			await queue.close();
		});
	};
	return {
		extension,
		get queue() {
			return currentQueue;
		},
	};
}

/** Learns tool experience or a directly expressed user preference, never a generic tool-free answer. */
export function isEvolutionLearningRunEligible(
	scope: EvolutionFactScope,
	source: EvolutionFactSource,
	toolCallCount: number,
): boolean {
	if (toolCallCount > 0) return true;
	return readEvolutionFactRun(scope, source).entries.some(
		(entry) =>
			entry.type === "message" &&
			entry.message.role === "user" &&
			hasExplicitEvolutionPreference(
				typeof entry.message.content === "string"
					? entry.message.content
					: entry.message.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n"),
			),
	);
}
