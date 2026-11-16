/** Builds A/B/C background snapshots from one persisted learning run and its checked reflection. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, SystemMessage, Tool, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { buildReportReflectionContext } from "./report-reflection-context.ts";
import { buildRunReflectionInput, type RunReflectionInput } from "./run-reflection-input.ts";
import {
	parseRunReflectionOutput,
	type RunReflectionOutput,
	verifyRunReflectionCandidate,
} from "./run-reflection-output.ts";
import type { ReflectionCandidateSource } from "./run-reflection-store.ts";

interface LearningSource extends ReflectionCandidateSource {
	sourceSummaryEntryId: string;
}

export interface ReportLearningRun {
	resultFile: string;
	resultId: string;
	taskId: string;
	source: LearningSource;
	input: RunReflectionInput;
	history: string;
}

export interface ReportRunReflection {
	source: ReflectionCandidateSource;
	output: RunReflectionOutput;
}

export interface ReportTaskBackgrounds {
	version: 1;
	learningResultFile: string;
	learningResultId: string;
	learningTaskId: string;
	source: LearningSource;
	reflection: RunReflectionOutput;
	/** Present when a saved model-generation record backs the reflection. */
	reflectionRecord?: { file: string; id: string; sha256: string };
	backgrounds: { A: ""; B: string; C: string };
}

type HistoryMessage =
	| {
			role: "system";
			toolsAdded: NonNullable<SystemMessage["toolsAdded"]>;
			toolsRemoved: NonNullable<SystemMessage["toolsRemoved"]>;
	  }
	| { role: "user"; content: UserMessage["content"] }
	| { role: "assistant"; content: AssistantMessage["content"]; stopReason: AssistantMessage["stopReason"] }
	| {
			role: "toolResult";
			toolCallId: string;
			toolName: string;
			content: ToolResultMessage["content"];
			isError: boolean;
	  };

const nonBlankString = Type.String({ pattern: "\\S" });
const learningResultSchema = Type.Object({
	version: Type.Literal(1),
	id: nonBlankString,
	taskId: nonBlankString,
	status: Type.Literal("completed"),
	verdict: Type.Object({
		status: Type.Literal("passed"),
		outcome: Type.Union([Type.Literal("downloaded"), Type.Literal("reported_failure")]),
	}),
	source: Type.Object(
		{
			sessionId: nonBlankString,
			sessionFile: nonBlankString,
			beforeRunEntryId: Type.Union([nonBlankString, Type.Null()]),
			sourceSummaryEntryId: nonBlankString,
		},
		{ additionalProperties: false },
	),
	finalResponse: Type.String(),
});

/** Reads the needed result fields and a read-only snapshot of the selected learning run. */
export function readReportLearningRun(resultFile: string): ReportLearningRun {
	// The persisted result is a trust boundary; unrelated metrics are not consumed here.
	const result: unknown = JSON.parse(readFileSync(resultFile, "utf8"));
	if (!Check(learningResultSchema, result)) {
		throw new Error("Learning requires a completed, passed version 1 result with persisted source IDs.");
	}
	if (!isAbsolute(result.source.sessionFile)) throw new Error("The learning session path must be absolute.");
	const source: LearningSource = { ...result.source, sessionFile: resolve(result.source.sessionFile) };
	const entries = parseSessionEntries(readFileSync(source.sessionFile, "utf8"));
	// Loading into memory avoids open() initializing an empty file or rewriting disk migrations.
	const session = SessionManager.inMemory(dirname(source.sessionFile), undefined, entries);
	if (session.getSessionId() !== source.sessionId) throw new Error("The learning source session ID does not match.");
	const input = buildRunReflectionInput(session, source.beforeRunEntryId, source.sourceSummaryEntryId);
	const response = input.finalResponse?.message;
	if (
		!response ||
		response.stopReason === "error" ||
		response.stopReason === "aborted" ||
		response.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("")
			.trim() !== result.finalResponse
	) {
		throw new Error("The learning result must match the selected run's completed final response.");
	}
	return {
		resultFile: resolve(resultFile),
		resultId: result.id,
		taskId: result.taskId,
		source,
		input,
		history: renderOriginalHistory(session, source),
	};
}

/** Checks the shared source and returns immutable strings for each group's background. */
export function buildReportTaskBackgrounds(
	learning: ReportLearningRun,
	reflection: ReportRunReflection,
): ReportTaskBackgrounds {
	const { source, output } = reflection;
	if (
		source.sessionId !== learning.source.sessionId ||
		resolve(source.sessionFile) !== learning.source.sessionFile ||
		source.beforeRunEntryId !== learning.source.beforeRunEntryId ||
		output.sourceSummaryEntryId !== learning.source.sourceSummaryEntryId
	) {
		throw new Error("History and reflection must identify the same learning session, boundary, and summary.");
	}
	let candidateBackground = "";
	if (output.status === "candidate") {
		verifyRunReflectionCandidate(output, learning.input);
		candidateBackground = JSON.stringify(
			{ status: output.status, applicability: output.applicability, action: output.action },
			null,
			2,
		);
	}
	return {
		version: 1,
		learningResultFile: learning.resultFile,
		learningResultId: learning.resultId,
		learningTaskId: learning.taskId,
		source: learning.source,
		reflection: output,
		backgrounds: { A: "", B: learning.history, C: candidateBackground },
	};
}

const acceptedReflectionFileSchema = Type.Object({
	version: Type.Literal(1),
	id: nonBlankString,
	status: Type.Literal("accepted"),
	learningResultFile: nonBlankString,
	learningResultId: nonBlankString,
	learningTaskId: nonBlankString,
	source: learningResultSchema.properties.source,
	context: Type.Object(
		{
			messages: Type.Tuple([
				Type.Object({ role: Type.Literal("system"), content: Type.String(), timestamp: Type.Number() }),
				Type.Object({ role: Type.Literal("user"), content: Type.String(), timestamp: Type.Number() }),
			]),
		},
		{ additionalProperties: false },
	),
	response: Type.Object({
		stopReason: Type.Literal("stop"),
		content: Type.Array(
			Type.Union([
				Type.Object({ type: Type.Literal("text"), text: Type.String() }),
				Type.Object({ type: Type.Literal("thinking"), thinking: Type.String() }),
			]),
		),
	}),
	output: Type.Object({ sourceSummaryEntryId: nonBlankString }),
});

/** Rechecks an accepted model record against its actual input/output and builds backgrounds with a file fingerprint. */
export function buildReportTaskBackgroundsFromReflectionFile(reflectionFile: string): ReportTaskBackgrounds {
	const bytes = readFileSync(reflectionFile);
	// A saved generation record is disk input; its accepted label alone is not sufficient evidence.
	const record: unknown = JSON.parse(bytes.toString("utf8"));
	if (!Check(acceptedReflectionFileSchema, record)) {
		throw new Error("Expected an accepted version 1 reflection record with a completed text response.");
	}
	if (!isAbsolute(record.learningResultFile)) throw new Error("The reflection learning-result path must be absolute.");
	const learning = readReportLearningRun(record.learningResultFile);
	if (
		record.learningResultId !== learning.resultId ||
		record.learningTaskId !== learning.taskId ||
		!isDeepStrictEqual(record.source, learning.source)
	) {
		throw new Error("The reflection record must identify the same learning result, session, boundary, and summary.");
	}
	const expectedContext = buildReportReflectionContext(learning.history, record.context.messages[0].timestamp);
	if (!isDeepStrictEqual(record.context, expectedContext)) {
		throw new Error(
			"The saved reflection input must match the selected learning trajectory and reflection instructions.",
		);
	}
	const text = record.response.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	const output = parseRunReflectionOutput(text, learning.input);
	if (!isDeepStrictEqual(record.output, output)) {
		throw new Error("The saved checked output must match the original model response and its learning evidence.");
	}
	return {
		...buildReportTaskBackgrounds(learning, { source: learning.source, output }),
		reflectionRecord: {
			file: resolve(reflectionFile),
			id: record.id,
			sha256: createHash("sha256").update(bytes).digest("hex"),
		},
	};
}

const backgroundFileSchema = Type.Object(
	{
		version: Type.Literal(1),
		learningResultFile: nonBlankString,
		learningResultId: nonBlankString,
		learningTaskId: nonBlankString,
		source: learningResultSchema.properties.source,
		reflection: Type.Object({ sourceSummaryEntryId: nonBlankString }),
		reflectionRecord: Type.Optional(
			Type.Object(
				{ file: nonBlankString, id: nonBlankString, sha256: Type.String({ pattern: "^[a-f0-9]{64}$" }) },
				{ additionalProperties: false },
			),
		),
		backgrounds: Type.Object(
			{ A: Type.Literal(""), B: Type.String(), C: Type.String() },
			{ additionalProperties: false },
		),
	},
	{ additionalProperties: false },
);

/** Reads a saved bundle and verifies its source, reflection, and exact group strings before use. */
export function readReportTaskBackgrounds(backgroundFile: string): ReportTaskBackgrounds {
	// The saved bundle is a disk-input trust boundary; do not inject its strings before checking provenance.
	const stored: unknown = JSON.parse(readFileSync(backgroundFile, "utf8"));
	if (!Check(backgroundFileSchema, stored)) throw new Error("Expected a version 1 report background file.");
	if (!isAbsolute(stored.learningResultFile) || !isAbsolute(stored.source.sessionFile)) {
		throw new Error("Background source paths must be absolute.");
	}
	let rebuilt: ReportTaskBackgrounds;
	if (stored.reflectionRecord) {
		if (!isAbsolute(stored.reflectionRecord.file)) throw new Error("The reflection-record path must be absolute.");
		rebuilt = buildReportTaskBackgroundsFromReflectionFile(stored.reflectionRecord.file);
	} else {
		const learning = readReportLearningRun(stored.learningResultFile);
		const { sourceSummaryEntryId, ...proposal } = stored.reflection;
		const output = parseRunReflectionOutput(JSON.stringify(proposal), learning.input);
		if (sourceSummaryEntryId !== output.sourceSummaryEntryId) {
			throw new Error("The saved reflection must reference the selected learning summary.");
		}
		rebuilt = buildReportTaskBackgrounds(learning, { source: stored.source, output });
	}
	if (!isDeepStrictEqual(stored, rebuilt)) {
		throw new Error("Saved background metadata and text must match their learning source and reflection.");
	}
	return rebuilt;
}

function renderOriginalHistory(session: SessionManager, source: LearningSource): string {
	const branch = session.getBranch(source.sourceSummaryEntryId);
	// buildRunReflectionInput already verified this boundary belongs to the selected branch.
	const boundary =
		source.beforeRunEntryId === null ? -1 : branch.findIndex((entry) => entry.id === source.beforeRunEntryId);
	const initialTools = new Map<string, Tool>();
	const messages: HistoryMessage[] = [];
	for (const [index, entry] of branch.entries()) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (index <= boundary) {
			if (message.role === "system") {
				for (const tool of message.toolsRemoved ?? []) initialTools.delete(tool.name);
				for (const tool of message.toolsAdded ?? []) initialTools.set(tool.name, tool);
			}
			continue;
		}
		switch (message.role) {
			case "system":
				if (message.toolsAdded?.length || message.toolsRemoved?.length) {
					messages.push({
						role: "system",
						toolsAdded: message.toolsAdded ?? [],
						toolsRemoved: message.toolsRemoved ?? [],
					});
				}
				break;
			case "user":
				messages.push({ role: message.role, content: message.content });
				break;
			case "assistant":
				messages.push({ role: message.role, content: message.content, stopReason: message.stopReason });
				break;
			case "toolResult":
				messages.push({
					role: message.role,
					toolCallId: message.toolCallId,
					toolName: message.toolName,
					content: message.content,
					isError: message.isError,
				});
				break;
		}
	}
	return JSON.stringify({ initialTools: [...initialTools.values()], messages }, null, 2);
}
