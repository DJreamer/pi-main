/** Exercises run summaries through Pi's real event pipeline with a faux model. */

import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace, { type EvolutionRunSummary } from "../../../../.pi/extensions/evolution-run-trace.ts";
import { createHarness, type Harness } from "./harness.ts";

function readSummaries(harness: Harness): EvolutionRunSummary[] {
	return harness.sessionManager.getEntries().flatMap((entry) => {
		if (entry.type !== "custom" || entry.customType !== "evolution-run") return [];
		// In this harness, only the recorder writes entries with this custom type.
		return [entry.data as EvolutionRunSummary];
	});
}

describe("evolution run trace", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(extensionFactories: InlineExtension[] = []): Promise<Harness> {
		const harness = await createHarness({
			tools: [],
			extensionFactories: [evolutionRunTrace, ...extensionFactories],
		});
		harnesses.push(harness);
		return harness;
	}

	it("records a run with no tools", async () => {
		const harness = await setup();
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("answer without tools");

		const summaries = readSummaries(harness);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toEqual({
			runId: expect.any(String),
			startedAt: expect.any(String),
			durationMs: expect.any(Number),
			toolCallCount: 0,
			toolErrorCount: 0,
			aborted: false,
			toolCalls: [],
		});
		expect(summaries[0].durationMs).toBeGreaterThanOrEqual(0);
	});

	it("keeps separate calls to the same tool", async () => {
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					name: "echo",
					label: "Echo",
					description: "Return the supplied text",
					parameters: Type.Object({ text: Type.String() }),
					execute: async (_id, params) => ({ content: [{ type: "text", text: params.text }], details: {} }),
				});
			},
		]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("echo", { text: "first" }, { id: "call-first" }),
					fauxToolCall("echo", { text: "second" }, { id: "call-second" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("call echo twice");

		const [summary] = readSummaries(harness);
		expect(summary.toolCallCount).toBe(2);
		expect(summary.toolErrorCount).toBe(0);
		expect(summary.toolCalls).toHaveLength(2);
		expect(summary.toolCalls).toEqual(
			expect.arrayContaining([
				{ toolCallId: "call-first", toolName: "echo", isError: false, durationMs: expect.any(Number) },
				{ toolCallId: "call-second", toolName: "echo", isError: false, durationMs: expect.any(Number) },
			]),
		);
	});

	it("records a failed call and its correction in one settled run", async () => {
		let executions = 0;
		let feedbackBeforeCorrection: ToolResultMessage[] = [];
		const resultCalls: string[] = [];
		const summaryCountsBeforeCorrection: number[] = [];
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					name: "echo",
					label: "Echo",
					description: "Return the supplied text",
					parameters: Type.Object({ text: Type.String() }),
					execute: async (_id, params) => {
						executions++;
						return { content: [{ type: "text", text: params.text }], details: {} };
					},
				});
				pi.on("tool_result", (event) => {
					resultCalls.push(event.toolCallId);
				});
			},
		]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", {}, { id: "call-invalid" })], { stopReason: "toolUse" }),
			(context) => {
				feedbackBeforeCorrection = context.messages.filter(
					(message): message is ToolResultMessage => message.role === "toolResult",
				);
				summaryCountsBeforeCorrection.push(readSummaries(harness).length);
				return fauxAssistantMessage([fauxToolCall("echo", { text: "recovered" }, { id: "call-corrected" })], {
					stopReason: "toolUse",
				});
			},
			fauxAssistantMessage("Recovered: recovered"),
		]);

		await harness.session.prompt("call echo and correct a missing text argument");

		// Assert outside the faux callback: provider callbacks turn thrown errors into model responses.
		expect(feedbackBeforeCorrection).toHaveLength(1);
		expect(feedbackBeforeCorrection[0]).toMatchObject({ toolCallId: "call-invalid", isError: true });
		const feedbackText = feedbackBeforeCorrection[0].content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		expect(feedbackText).toContain('Validation failed for tool "echo"');
		expect(feedbackText).toContain("text");
		expect(summaryCountsBeforeCorrection).toEqual([0]);
		expect(executions).toBe(1);
		expect(resultCalls).toEqual(["call-corrected"]);
		expect(harness.eventsOfType("tool_execution_end")).toHaveLength(2);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(harness.session.getLastAssistantText()).toBe("Recovered: recovered");
		const summaries = readSummaries(harness);
		expect(summaries).toHaveLength(1);
		expect(summaries[0]).toMatchObject({ toolCallCount: 2, toolErrorCount: 1, aborted: false });
		expect(summaries[0].toolCalls).toEqual([
			{ toolCallId: "call-invalid", toolName: "echo", isError: true },
			{ toolCallId: "call-corrected", toolName: "echo", isError: false, durationMs: expect.any(Number) },
		]);
	});

	it("records blocked, unknown, and invalid calls that skip tool_result", async () => {
		let executions = 0;
		let resultEvents = 0;
		const interceptedCalls: string[] = [];
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					name: "echo",
					label: "Echo",
					description: "Echo text",
					parameters: Type.Object({ text: Type.String() }),
					execute: async () => {
						executions++;
						return { content: [{ type: "text", text: "unexpected execution" }], details: {} };
					},
				});
				pi.on("tool_call", (event) => {
					interceptedCalls.push(event.toolCallId);
					return { block: true, reason: "Blocked for this test" };
				});
				pi.on("tool_result", () => {
					resultEvents++;
				});
			},
		]);
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("echo", { text: "blocked" }, { id: "call-blocked" }),
					fauxToolCall("missing", {}, { id: "call-missing" }),
					// Missing required text cannot be repaired by argument coercion.
					fauxToolCall("echo", {}, { id: "call-invalid" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("attempt three calls");

		const [summary] = readSummaries(harness);
		expect(executions).toBe(0);
		expect(resultEvents).toBe(0);
		expect(interceptedCalls).toEqual(["call-blocked"]);
		expect(summary.toolCallCount).toBe(3);
		expect(summary.toolErrorCount).toBe(3);
		expect(summary.toolCalls).toEqual([
			{ toolCallId: "call-blocked", toolName: "echo", isError: true },
			{ toolCallId: "call-missing", toolName: "missing", isError: true },
			{ toolCallId: "call-invalid", toolName: "echo", isError: true },
		]);
	});

	it("records the final error status after tool_result handlers", async () => {
		const harness = await setup([
			(pi) => {
				pi.registerTool({
					name: "noop",
					label: "Noop",
					description: "Return a result for inspection",
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				});
				pi.on("tool_result", () => ({ isError: true }));
			},
		]);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("noop", {}, { id: "call-reviewed" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("inspect the tool result");

		const [summary] = readSummaries(harness);
		expect(summary.toolErrorCount).toBe(1);
		expect(summary.toolCalls).toEqual([
			{ toolCallId: "call-reviewed", toolName: "noop", isError: true, durationMs: expect.any(Number) },
		]);
	});

	it("waits for final settlement across low-level continuations", async () => {
		let continued = false;
		const summaryCountsAtAgentEnd: number[] = [];
		const harness = await setup([
			(pi) => {
				pi.on("agent_end", () => {
					summaryCountsAtAgentEnd.push(readSummaries(harness).length);
				});
				pi.on("agent_before_settle", (event) => {
					if (continued) return;
					continued = true;
					return {
						entries: [
							...event.entries,
							{ type: "custom_message", customType: "test-continue", content: "Continue once", display: false },
						],
						continue: true,
					};
				});
			},
		]);
		harness.setResponses([fauxAssistantMessage("first response"), fauxAssistantMessage("final response")]);

		await harness.session.prompt("run with one continuation");

		expect(summaryCountsAtAgentEnd).toEqual([0, 0]);
		expect(harness.eventsOfType("agent_end")).toHaveLength(2);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(readSummaries(harness)).toHaveLength(1);
	});

	it("records cancellation even after the last model response completed", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const harness = await setup([
			(pi) => {
				pi.on("agent_before_settle", async () => {
					started.resolve();
					await release.promise;
				});
			},
		]);
		harness.setResponses([fauxAssistantMessage("done")]);

		const prompt = harness.session.prompt("run until cancelled");
		await started.promise;
		const abort = harness.session.abort();
		release.resolve();
		await Promise.all([prompt, abort]);

		expect(readSummaries(harness)).toHaveLength(1);
		expect(readSummaries(harness)[0].aborted).toBe(true);
	});

	it("resets between runs and keeps summaries out of model context", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("missing", {}, { id: "previous-call" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("first response"),
		]);
		await harness.session.prompt("first task");
		const [first] = readSummaries(harness);
		expect(first.toolCallCount).toBe(1);
		expect(first.toolErrorCount).toBe(1);

		let secondRequest = "";
		harness.setResponses([
			(context) => {
				secondRequest = JSON.stringify(context.messages);
				return fauxAssistantMessage("second response");
			},
		]);
		await harness.session.prompt("second task");

		const summaries = readSummaries(harness);
		expect(secondRequest).not.toBe("");
		expect(secondRequest).not.toContain(first.runId);
		expect(summaries).toHaveLength(2);
		expect(summaries[1].runId).not.toBe(first.runId);
		expect(summaries[1].toolCallCount).toBe(0);
		expect(summaries[1].toolErrorCount).toBe(0);
		expect(summaries[1].toolCalls).toEqual([]);
	});
});
