/** Parses reflection proposals and checks their evidence against the selected run. */

import { declarationsEqual } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { RunReflectionInput } from "./run-reflection-input.ts";

const nonBlankString = Type.String({ pattern: "\\S" });
const reflectionOutputSchema = Type.Union([
	Type.Object(
		{
			status: Type.Literal("candidate"),
			applicability: Type.Object(
				{ toolName: nonBlankString, condition: nonBlankString },
				{ additionalProperties: false },
			),
			action: nonBlankString,
			evidence: Type.Object(
				{ failedCallId: nonBlankString, correctedCallId: nonBlankString },
				{ additionalProperties: false },
			),
		},
		{ additionalProperties: false },
	),
	Type.Object({ status: Type.Literal("none"), reason: nonBlankString }, { additionalProperties: false }),
]);

export type RunReflectionOutput = Static<typeof reflectionOutputSchema> & { sourceSummaryEntryId: string };
export type RunReflectionCandidate = Extract<RunReflectionOutput, { status: "candidate" }>;

/** Accepts candidate/none JSON, verifies recovery evidence, and binds its source summary. */
export function parseRunReflectionOutput(json: string, input: RunReflectionInput): RunReflectionOutput {
	// Reflection JSON is model output: validate this wire input before using any fields.
	const proposal: unknown = JSON.parse(json);
	if (!Check(reflectionOutputSchema, proposal)) {
		throw new Error("Reflection output must match the candidate/none schema.");
	}
	if (proposal.status === "none") {
		return { status: "none", reason: proposal.reason, sourceSummaryEntryId: input.summary.id };
	}
	const candidate: RunReflectionCandidate = {
		status: "candidate",
		applicability: proposal.applicability,
		action: proposal.action,
		evidence: proposal.evidence,
		sourceSummaryEntryId: input.summary.id,
	};
	verifyRunReflectionCandidate(candidate, input);
	return candidate;
}

/** Checks a typed candidate's evidence against freshly loaded source records. */
export function verifyRunReflectionCandidate(candidate: RunReflectionCandidate, input: RunReflectionInput): void {
	if (candidate.sourceSummaryEntryId !== input.summary.id) {
		throw new Error("The candidate must reference the selected run summary.");
	}
	// References in a schema-valid proposal still need to identify evidence in this run.
	const failedSteps = input.steps.filter((step) => step.call.id === candidate.evidence.failedCallId);
	const correctedSteps = input.steps.filter((step) => step.call.id === candidate.evidence.correctedCallId);
	if (failedSteps.length !== 1 || correctedSteps.length !== 1) {
		throw new Error("Evidence must identify exactly one failed call and one corrected call in this run.");
	}
	const failed = failedSteps[0];
	const corrected = correctedSteps[0];
	// Calls from one assistant message were issued together, before either result was available.
	if (input.steps.indexOf(failed) >= input.steps.indexOf(corrected) || failed.callEntryId === corrected.callEntryId) {
		throw new Error("The corrected call must follow the failed call in a later assistant message.");
	}
	if (
		failed.call.name !== candidate.applicability.toolName ||
		corrected.call.name !== candidate.applicability.toolName
	) {
		throw new Error("Both evidence calls must use the applicability tool.");
	}
	if (failed.result === null || corrected.result === null) {
		throw new Error("Both evidence calls must have recorded results.");
	}
	if (!failed.result.message.isError || corrected.result.message.isError) {
		throw new Error("Evidence must contain a failed call followed by a successful call.");
	}
	if (
		failed.declaration === null ||
		corrected.declaration === null ||
		!declarationsEqual(failed.declaration, corrected.declaration)
	) {
		throw new Error("Both evidence calls must have matching tool declarations.");
	}
}
