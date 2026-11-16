/** Records a metadata-only summary when a Pi run settles. */

import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EvolutionFactSource } from "../lib/evolution/fact-store.ts";
import { type EvolutionRunRecorded, evolutionRunRecordedChannel } from "../lib/evolution/run-recorded-event.ts";

interface ToolCallTrace {
	toolCallId: string;
	toolName: string;
	isError: boolean;
	durationMs?: number;
}

export interface EvolutionRunSummary {
	runId: string;
	startedAt: string;
	durationMs: number;
	toolCallCount: number;
	toolErrorCount: number;
	aborted: boolean;
	toolCalls: ToolCallTrace[];
}

type RecorderState =
	| { kind: "idle" }
	| {
			kind: "recording";
			runId: string;
			startedAt: string;
			startTick: number;
			toolCalls: ToolCallTrace[];
			source: Omit<EvolutionFactSource, "sourceSummaryEntryId"> | null;
	  };

/** Saves one evolution-run entry per run without adding it to model context. */
export default function evolutionRunTrace(pi: ExtensionAPI): void {
	let state: RecorderState = { kind: "idle" };

	pi.on("before_agent_start", (_event, ctx) => {
		const sessionFile = ctx.sessionManager.getSessionFile();
		state = {
			kind: "recording",
			runId: randomUUID(),
			startedAt: new Date().toISOString(),
			startTick: performance.now(),
			toolCalls: [],
			source:
				sessionFile === undefined
					? null
					: {
							sessionId: ctx.sessionManager.getSessionId(),
							sessionFile,
							beforeRunEntryId: ctx.sessionManager.getLeafId(),
						},
		};
	});

	pi.on("tool_execution_end", (event) => {
		if (state.kind !== "recording") return;

		state.toolCalls.push({
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			isError: event.isError,
			// Missing duration means execute() did not run, rather than taking zero milliseconds.
			...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
		});
	});

	pi.on("agent_settled", (event, ctx) => {
		if (state.kind !== "recording") return;

		const summary: EvolutionRunSummary = {
			runId: state.runId,
			startedAt: state.startedAt,
			durationMs: Math.round(performance.now() - state.startTick),
			toolCallCount: state.toolCalls.length,
			toolErrorCount: state.toolCalls.filter((call) => call.isError).length,
			aborted: event.aborted,
			toolCalls: state.toolCalls,
		};
		const source = state.source;
		state = { kind: "idle" };
		pi.appendEntry<EvolutionRunSummary>("evolution-run", summary);
		// In-memory sessions have no persisted evidence to hand to a background learner.
		if (source === null) return;
		// appendEntry's synchronous subscribers can advance the leaf again before it returns.
		const summaryEntry = ctx.sessionManager
			.getEntries()
			.findLast(
				(entry) => entry.type === "custom" && entry.customType === "evolution-run" && entry.data === summary,
			);
		if (!summaryEntry) throw new Error("The recorded run summary could not be found.");
		pi.events.emit(evolutionRunRecordedChannel, {
			source: { ...source, sourceSummaryEntryId: summaryEntry.id },
			aborted: summary.aborted,
			toolCallCount: summary.toolCallCount,
		} satisfies EvolutionRunRecorded);
	});
}
