/** Checks reflection proposals against session evidence produced with the faux model. */

import { type AssistantMessage, fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { buildRunReflectionInput, type RunReflectionInput } from "../../examples/sdk/run-reflection-input.ts";
import { parseRunReflectionOutput } from "../../examples/sdk/run-reflection-output.ts";
import { createHarness, type Harness } from "./harness.ts";

const candidate = {
	status: "candidate",
	applicability: { toolName: "echo", condition: "The current declaration requires text." },
	action: "Read text from the current task and include it in the echo call.",
	evidence: { failedCallId: "failed", correctedCallId: "corrected" },
};

describe("run reflection output", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function recordRun(
		responses: AssistantMessage[] = [
			fauxAssistantMessage([fauxToolCall("echo", {}, { id: "failed" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("echo", { text: "fixed" }, { id: "corrected" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Completed"),
		],
	): Promise<RunReflectionInput> {
		const harness = await createHarness({
			tools: [],
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
			extensionFactories: [
				evolutionRunTrace,
				(pi) => {
					for (const name of ["echo", "other"]) {
						pi.registerTool({
							name,
							label: name,
							description: "Return the supplied text",
							parameters: Type.Object({ text: Type.String() }),
							execute: async (_id, params) => ({ content: [{ type: "text", text: params.text }], details: {} }),
						});
					}
				},
			],
		});
		harnesses.push(harness);
		const beforeRunEntryId = harness.sessionManager.getLeafId();
		harness.setResponses(responses);
		await harness.session.prompt("echo fixed and correct any missing argument");
		const summary = harness.sessionManager
			.getBranch()
			.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-run");
		if (!summary) throw new Error("Expected a run summary.");
		return buildRunReflectionInput(harness.sessionManager, beforeRunEntryId, summary.id);
	}

	it("accepts a candidate and binds the program's source summary", async () => {
		const input = await recordRun();
		const output = parseRunReflectionOutput(JSON.stringify(candidate), input);
		expect(output).toEqual({ ...candidate, sourceSummaryEntryId: input.summary.id });
		expect(input.taskVerdict).toEqual({ status: "unverified" });
	});

	it("accepts none when the scripted model has no recovery lesson", async () => {
		const input = await recordRun([
			fauxAssistantMessage([fauxToolCall("echo", { text: "fixed" }, { id: "direct" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Completed"),
		]);
		const proposal = { status: "none", reason: "No failed call followed by a correction." };
		expect(parseRunReflectionOutput(JSON.stringify(proposal), input)).toEqual({
			...proposal,
			sourceSummaryEntryId: input.summary.id,
		});
	});

	it("rejects malformed JSON", async () => {
		const input = await recordRun();
		expect(() => parseRunReflectionOutput("{", input)).toThrow(SyntaxError);
	});

	it.each([
		{ label: "self-assigned verification", value: { ...candidate, status: "verified" } },
		{ label: "source override", value: { ...candidate, sourceSummaryEntryId: "forged" } },
		{ label: "blank action", value: { ...candidate, action: " \n " } },
		{
			label: "wrong tool-name type",
			value: { ...candidate, applicability: { toolName: 123, condition: "required" } },
		},
		{
			label: "unexpected evidence fields",
			value: { ...candidate, evidence: { ...candidate.evidence, verified: true } },
		},
		{ label: "blank none reason", value: { status: "none", reason: " " } },
	])("rejects $label at the model-output boundary", async ({ value }) => {
		const input = await recordRun();
		expect(() => parseRunReflectionOutput(JSON.stringify(value), input)).toThrow(
			"Reflection output must match the candidate/none schema.",
		);
	});

	it.each([
		{ failedCallId: "outside-this-run", correctedCallId: "corrected" },
		{ failedCallId: "failed", correctedCallId: "outside-this-run" },
	])("rejects evidence outside the current run: %j", async (evidence) => {
		const input = await recordRun();
		expect(() => parseRunReflectionOutput(JSON.stringify({ ...candidate, evidence }), input)).toThrow(
			"Evidence must identify exactly one failed call and one corrected call in this run.",
		);
	});

	it("rejects reversed evidence order", async () => {
		const input = await recordRun();
		const evidence = { failedCallId: "corrected", correctedCallId: "failed" };
		expect(() => parseRunReflectionOutput(JSON.stringify({ ...candidate, evidence }), input)).toThrow(
			"The corrected call must follow the failed call in a later assistant message.",
		);
	});

	it("rejects calls issued together as evidence of feedback-driven correction", async () => {
		const input = await recordRun([
			fauxAssistantMessage(
				[fauxToolCall("echo", {}, { id: "failed" }), fauxToolCall("echo", { text: "fixed" }, { id: "corrected" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Completed"),
		]);
		expect(() => parseRunReflectionOutput(JSON.stringify(candidate), input)).toThrow(
			"The corrected call must follow the failed call in a later assistant message.",
		);
	});

	const invalidResultPairs: { label: string; firstArgs: JsonObject; secondArgs: JsonObject }[] = [
		{ label: "a successful first call", firstArgs: { text: "first" }, secondArgs: { text: "second" } },
		{ label: "a failed correction", firstArgs: {}, secondArgs: {} },
	];
	it.each(invalidResultPairs)("rejects $label as recovery evidence", async ({ firstArgs, secondArgs }) => {
		const input = await recordRun([
			fauxAssistantMessage([fauxToolCall("echo", firstArgs, { id: "failed" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("echo", secondArgs, { id: "corrected" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Completed"),
		]);
		expect(() => parseRunReflectionOutput(JSON.stringify(candidate), input)).toThrow(
			"Evidence must contain a failed call followed by a successful call.",
		);
	});

	it("rejects a correction without a recorded result", async () => {
		const input = await recordRun([
			fauxAssistantMessage([fauxToolCall("echo", {}, { id: "failed" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("echo", { text: "fixed" }, { id: "corrected" })], {
				stopReason: "error",
				errorMessage: "Scripted response failure",
			}),
		]);
		expect(() => parseRunReflectionOutput(JSON.stringify(candidate), input)).toThrow(
			"Both evidence calls must have recorded results.",
		);
	});

	it("rejects evidence from a different tool", async () => {
		const input = await recordRun([
			fauxAssistantMessage([fauxToolCall("echo", {}, { id: "failed" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("other", { text: "fixed" }, { id: "corrected" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Completed"),
		]);
		expect(() => parseRunReflectionOutput(JSON.stringify(candidate), input)).toThrow(
			"Both evidence calls must use the applicability tool.",
		);
	});

	it("rejects changed tool declarations", async () => {
		const input = await recordRun();
		const changed: RunReflectionInput = {
			...input,
			steps: input.steps.map((step, index) =>
				index === 1
					? {
							...step,
							declaration: {
								name: "echo",
								description: "Return the supplied text",
								parameters: Type.Object({ text: Type.Union([Type.String(), Type.Number()]) }),
							},
						}
					: step,
			),
		};
		expect(() => parseRunReflectionOutput(JSON.stringify(candidate), changed)).toThrow(
			"Both evidence calls must have matching tool declarations.",
		);
	});

	it("rejects missing tool declarations", async () => {
		const input = await recordRun();
		const missing: RunReflectionInput = {
			...input,
			steps: input.steps.map((step, index) => (index === 0 ? { ...step, declaration: null } : step)),
		};
		expect(() => parseRunReflectionOutput(JSON.stringify(candidate), missing)).toThrow(
			"Both evidence calls must have matching tool declarations.",
		);
	});

	it("rejects ambiguous call IDs", async () => {
		const input = await recordRun();
		const ambiguous = { ...input, steps: [...input.steps, input.steps[0]] };
		expect(() => parseRunReflectionOutput(JSON.stringify(candidate), ambiguous)).toThrow(
			"Evidence must identify exactly one failed call and one corrected call in this run.",
		);
	});
});
