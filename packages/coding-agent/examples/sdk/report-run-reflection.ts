/** Generates one reflection proposal from a persisted report run and records its validation and usage. */

import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { Api, AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { buildReportReflectionContext } from "./report-reflection-context.ts";
import { type ReportLearningRun, readReportLearningRun } from "./report-task-backgrounds.ts";
import { parseRunReflectionOutput, type RunReflectionOutput } from "./run-reflection-output.ts";

export const reportReflectionBudget = {
	maxModelRequests: 1,
	maxOutputTokens: 512,
	timeoutMs: 30_000,
	maxProviderRetries: 0,
	thinkingLevel: "off",
} as const;

export interface ReportReflectionOptions {
	learningResultFile: string;
	modelRuntime: ModelRuntime;
	model: Model<Api>;
	resultsDir: string;
}

type ReflectionOutcome =
	| { status: "accepted"; output: RunReflectionOutput }
	| { status: "rejected" | "error"; reason: string };

interface ReportReflectionRecord {
	version: 1;
	id: string;
	learningResultFile: string;
	learningResultId: string;
	learningTaskId: string;
	source: ReportLearningRun["source"];
	model: { provider: string; id: string; api: string; baseUrl: string };
	startedAt: string;
	budget: typeof reportReflectionBudget;
	context: Context;
	response: AssistantMessage | null;
	metrics: { durationMs: number; usageStatus: "reported" | "incomplete" };
}

export type ReportReflectionResult = ReportReflectionRecord & ReflectionOutcome;

/** Makes one tool-free completion, validates its proposal, and persists accepted and unsuccessful outcomes. */
export async function runReportReflection(
	options: ReportReflectionOptions,
): Promise<{ result: ReportReflectionResult; resultFile: string }> {
	const startedAt = new Date().toISOString();
	const startTick = performance.now();
	const learning = readReportLearningRun(options.learningResultFile);
	const context = buildReportReflectionContext(learning.history, Date.now());
	let response: AssistantMessage | null = null;
	let outcome: ReflectionOutcome;
	try {
		response = await options.modelRuntime.completeSimple(options.model, context, {
			maxTokens: reportReflectionBudget.maxOutputTokens,
			timeoutMs: reportReflectionBudget.timeoutMs,
			maxRetries: reportReflectionBudget.maxProviderRetries,
			signal: AbortSignal.timeout(reportReflectionBudget.timeoutMs),
			// Omitted reasoning selects off; this completion has no agent loop, tools, or follow-up requests.
		});
		outcome = validateReflectionResponse(response, learning);
	} catch (error) {
		outcome = { status: "error", reason: error instanceof Error ? error.message : String(error) };
	}
	const result: ReportReflectionResult = {
		version: 1,
		id: randomUUID(),
		learningResultFile: learning.resultFile,
		learningResultId: learning.resultId,
		learningTaskId: learning.taskId,
		source: learning.source,
		model: {
			provider: options.model.provider,
			id: options.model.id,
			api: options.model.api,
			baseUrl: options.model.baseUrl,
		},
		startedAt,
		budget: reportReflectionBudget,
		context,
		response,
		metrics: {
			durationMs: Math.round(performance.now() - startTick),
			usageStatus:
				response && ["stop", "length", "toolUse"].includes(response.stopReason) ? "reported" : "incomplete",
		},
		...outcome,
	};
	const directory = resolve(options.resultsDir);
	mkdirSync(directory, { recursive: true });
	const resultFile = join(directory, `${result.id}.json`);
	writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
	return { result, resultFile };
}

function validateReflectionResponse(response: AssistantMessage, learning: ReportLearningRun): ReflectionOutcome {
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		return { status: "error", reason: response.errorMessage ?? `Reflection ended with ${response.stopReason}.` };
	}
	if (response.stopReason !== "stop" || response.content.some((part) => part.type === "toolCall")) {
		return { status: "rejected", reason: "Reflection must finish normally with JSON text and no tool calls." };
	}
	const text = response.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("");
	try {
		return { status: "accepted", output: parseRunReflectionOutput(text, learning.input) };
	} catch (error) {
		return { status: "rejected", reason: error instanceof Error ? error.message : String(error) };
	}
}
