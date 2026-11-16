/** Checks reflection evidence against real session records produced with the faux model. */

import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { buildRunReflectionInput } from "../../examples/sdk/run-reflection-input.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("run reflection input", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(): Promise<Harness> {
		const harness = await createHarness({
			tools: [],
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
			extensionFactories: [
				evolutionRunTrace,
				(pi) => {
					pi.registerTool({
						name: "echo",
						label: "Echo",
						description: "Return the supplied text",
						parameters: Type.Object({ text: Type.String() }),
						execute: async (_id, params) => ({ content: [{ type: "text", text: params.text }], details: {} }),
					});
				},
			],
		});
		harnesses.push(harness);
		return harness;
	}

	function latestSummaryId(harness: Harness): string {
		const entry = harness.sessionManager
			.getBranch()
			.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-run");
		if (!entry) throw new Error("Expected a recorded run summary.");
		return entry.id;
	}

	it("preserves the failed call, correction, declarations, and source entry IDs", async () => {
		const harness = await setup();
		const beforeRunEntryId = harness.sessionManager.getLeafId();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", {}, { id: "invalid" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("echo", { text: "fixed" }, { id: "corrected" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Completed"),
		]);
		await harness.session.prompt("echo fixed and correct missing arguments");

		const input = buildRunReflectionInput(harness.sessionManager, beforeRunEntryId, latestSummaryId(harness));
		expect(input.taskMessages).toHaveLength(1);
		expect(input.taskMessages[0].message.content).toEqual([
			{ type: "text", text: "echo fixed and correct missing arguments" },
		]);
		expect(input.steps.map((step) => step.call.id)).toEqual(["invalid", "corrected"]);
		expect(input.steps[0].call.arguments).toEqual({});
		expect(input.steps[0].declaration?.parameters).toMatchObject({ required: ["text"] });
		expect(input.steps[0].result?.message).toMatchObject({ toolCallId: "invalid", isError: true });
		expect(input.steps[0].result?.message.content).toEqual([
			{ type: "text", text: expect.stringContaining('Validation failed for tool "echo"') },
		]);
		expect(input.steps[1].call.arguments).toEqual({ text: "fixed" });
		expect(input.steps[1].result?.message).toMatchObject({
			toolCallId: "corrected",
			isError: false,
			content: [{ type: "text", text: "fixed" }],
		});
		expect(harness.sessionManager.getEntry(input.steps[0].callEntryId)).toMatchObject({
			type: "message",
			message: { role: "assistant", content: [{ type: "toolCall", id: "invalid", name: "echo", arguments: {} }] },
		});
		expect(input.finalResponse?.message.content).toEqual([{ type: "text", text: "Completed" }]);
		expect(input.summary.data).toMatchObject({ toolCallCount: 2, toolErrorCount: 1 });
		expect(input.taskVerdict).toEqual({ status: "unverified" });
	});

	it("isolates a later run while replaying inherited tool declarations", async () => {
		const harness = await setup();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "previous" }, { id: "reused-id" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Previous reply"),
		]);
		await harness.session.prompt("previous task");
		const beforeRunEntryId = harness.sessionManager.getLeafId();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "current" }, { id: "reused-id" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Current reply"),
		]);
		await harness.session.prompt("current task");
		const summaryEntryId = latestSummaryId(harness);
		harness.sessionManager.appendMessage(fauxAssistantMessage("A message after the selected run"));

		const input = buildRunReflectionInput(harness.sessionManager, beforeRunEntryId, summaryEntryId);
		expect(input.taskMessages.map((entry) => entry.message.content)).toEqual([
			[{ type: "text", text: "current task" }],
		]);
		expect(input.steps).toHaveLength(1);
		expect(input.steps[0].call.arguments).toEqual({ text: "current" });
		expect(input.steps[0].declaration?.parameters).toMatchObject({ required: ["text"] });
		expect(input.steps[0].result?.message.content).toEqual([{ type: "text", text: "current" }]);
		expect(input.finalResponse?.message.content).toEqual([{ type: "text", text: "Current reply" }]);
		expect(JSON.stringify(input)).not.toContain("previous");
	});

	it("selects the summary's branch and rejects a boundary from another branch", async () => {
		const harness = await setup();
		const forkPoint = harness.sessionManager.appendCustomEntry("fork-point");
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "selected" }, { id: "selected-call" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Selected reply"),
		]);
		await harness.session.prompt("selected task");
		const summaryEntryId = latestSummaryId(harness);
		harness.sessionManager.branch(forkPoint);
		const otherBranchEntryId = harness.sessionManager.appendMessage(fauxAssistantMessage("Other branch"));

		const input = buildRunReflectionInput(harness.sessionManager, forkPoint, summaryEntryId);
		expect(input.steps.map((step) => step.call.id)).toEqual(["selected-call"]);
		expect(input.finalResponse?.message.content).toEqual([{ type: "text", text: "Selected reply" }]);
		expect(() => buildRunReflectionInput(harness.sessionManager, otherBranchEntryId, summaryEntryId)).toThrow(
			"The run boundary is not on the selected summary's session branch.",
		);
		expect(() => buildRunReflectionInput(harness.sessionManager, null, forkPoint)).toThrow(
			"Reflection input must end at an evolution-run summary.",
		);
	});

	it("keeps an unknown tool's error without inventing a declaration", async () => {
		const harness = await setup();
		const beforeRunEntryId = harness.sessionManager.getLeafId();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("missing", {}, { id: "unknown" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Unavailable tool"),
		]);
		await harness.session.prompt("attempt an unavailable tool");

		const input = buildRunReflectionInput(harness.sessionManager, beforeRunEntryId, latestSummaryId(harness));
		expect(input.steps).toHaveLength(1);
		expect(input.steps[0].declaration).toBeNull();
		expect(input.steps[0].result?.message).toMatchObject({ toolCallId: "unknown", isError: true });
		expect(input.taskVerdict.status).toBe("unverified");
	});

	it("keeps an unexecuted call without inventing a result after a model error", async () => {
		const harness = await setup();
		const beforeRunEntryId = harness.sessionManager.getLeafId();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "unfinished" }, { id: "unfinished" })], {
				stopReason: "error",
				errorMessage: "Scripted response failure",
			}),
		]);
		await harness.session.prompt("attempt echo before a model error");

		const input = buildRunReflectionInput(harness.sessionManager, beforeRunEntryId, latestSummaryId(harness));
		expect(input.steps).toHaveLength(1);
		expect(input.steps[0].call.id).toBe("unfinished");
		expect(input.steps[0].result).toBeNull();
		expect(input.finalResponse?.message.stopReason).toBe("error");
		expect(input.taskVerdict.status).toBe("unverified");
	});
});
