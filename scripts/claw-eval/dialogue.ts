// Keeps a public conversation in one Pi session and publishes one native learning source at its end.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { EvolutionRunSummary } from "../../.pi/extensions/evolution-run-trace.ts";
import { type EvolutionRunRecorded, evolutionRunRecordedChannel } from "../../.pi/lib/evolution/run-recorded-event.ts";

export function createDialogueSource() {
	let publish: ((aborted: boolean) => void) | undefined;
	let published = false;
	const calls: EvolutionRunSummary["toolCalls"] = [];
	const extension: ExtensionFactory = (pi) => {
		pi.on("before_agent_start", (_event, ctx) => {
			if (publish) return;
			const sessionFile = ctx.sessionManager.getSessionFile();
			assert.ok(sessionFile, "Multi-turn learning requires a persisted native session.");
			const beforeRunEntryId = ctx.sessionManager.getLeafId();
			const started = Date.now();
			publish = (aborted) => {
				const summary: EvolutionRunSummary = {
					runId: randomUUID(),
					startedAt: new Date(started).toISOString(),
					durationMs: Date.now() - started,
					toolCallCount: calls.length,
					toolErrorCount: calls.filter((call) => call.isError).length,
					aborted,
					toolCalls: calls,
				};
				pi.appendEntry("evolution-run", summary);
				const end = ctx.sessionManager.getEntries().findLast((e) => e.type === "custom" && e.data === summary);
				assert.ok(end, "Missing native dialogue summary.");
				pi.events.emit(evolutionRunRecordedChannel, {
					source: {
						sessionFile,
						sessionId: ctx.sessionManager.getSessionId(),
						beforeRunEntryId,
						sourceSummaryEntryId: end.id,
					},
					aborted,
					toolCallCount: calls.length,
				} satisfies EvolutionRunRecorded);
			};
		});
		pi.on("tool_execution_end", (event) => {
			calls.push({
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				isError: event.isError,
				durationMs: event.durationMs,
			});
		});
	};
	return {
		extension,
		finish(aborted: boolean) {
			assert.ok(publish && !published, "A dialogue must have exactly one source boundary.");
			published = true;
			publish(aborted);
		},
	};
}

export async function runDialogue(
	first: string,
	maxReplies: number,
	respond: (prompt: string) => Promise<AssistantMessage>,
	exchange: (round: number, answer: string) => Promise<string | null>,
): Promise<void> {
	let prompt = first;
	for (let round = 0; round <= maxReplies; round++) {
		const message = await respond(prompt);
		assert.ok(
			message.stopReason === "stop" || message.stopReason === "length",
			message.errorMessage ?? "Pi did not deliver an answer.",
		);
		const answer = message.content
			.filter((p) => p.type === "text")
			.map((p) => p.text)
			.join("\n");
		assert.ok(answer.trim(), "Pi returned no visible answer for the simulated user.");
		const next = await exchange(round, answer);
		if (next === null) return;
		assert.ok(round < maxReplies && next.trim(), "Unexpected simulated reply beyond the public turn limit.");
		prompt = `[user_agent]\n${next}`;
	}
}
