/** Runs one isolated report task with budgets and saves its outcome and reported usage. */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { AgentSession, SessionEntry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createReportExportEnvironment, type ReportExportTask, type ReportExportVerdict } from "./report-export.ts";

export interface ReportTaskBudget {
	maxToolAttempts: number;
	timeoutMs: number;
}

export const defaultReportTaskBudget: ReportTaskBudget = { maxToolAttempts: 8, timeoutMs: 30_000 };

export interface ReportTaskOptions {
	taskId: string;
	group: "A" | "B" | "C";
	task: ReportExportTask;
	background: string;
	budget: ReportTaskBudget;
	resultsDir: string;
	/** Returns a fresh session with these tools, the run recorder, and retries/compaction/cache warming disabled. */
	createSession(tools: ToolDefinition[]): Promise<AgentSession>;
}

interface ReportedUsage {
	status: "reported" | "incomplete";
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { providerReported: number; catalogEstimate: number; total: number };
}

interface ReportTaskRecord {
	version: 1;
	id: string;
	taskId: string;
	group: ReportTaskOptions["group"];
	month: string;
	background: string;
	startedAt: string;
	budget: ReportTaskBudget;
	model: { provider: string; id: string } | null;
	source: {
		sessionId: string;
		sessionFile: string | null;
		beforeRunEntryId: string | null;
		sourceSummaryEntryId: string | null;
	} | null;
	finalResponse: string | null;
	metrics: {
		durationMs: number;
		toolAttempts: number;
		admittedToolAttempts: number;
		toolExecutions: number;
		toolErrors: number;
		usage: ReportedUsage;
	};
}

type BudgetReason = "tool_attempts" | "timeout";
export type ReportTaskResult = ReportTaskRecord &
	(
		| { status: "completed"; verdict: ReportExportVerdict }
		| { status: "budget_exceeded"; reason: BudgetReason }
		| { status: "error"; reason: string }
	);

/** Creates fresh task state, owns the supplied session, waits for cancellation, and writes one result JSON. */
export async function runReportTask(
	options: ReportTaskOptions,
): Promise<{ result: ReportTaskResult; resultFile: string }> {
	// Budget policy: exact attempt counts and a positive timeout within Node's timer range.
	if (!Number.isSafeInteger(options.budget.maxToolAttempts) || options.budget.maxToolAttempts < 0) {
		throw new Error("maxToolAttempts must be a non-negative safe integer.");
	}
	if (
		!Number.isSafeInteger(options.budget.timeoutMs) ||
		options.budget.timeoutMs <= 0 ||
		options.budget.timeoutMs > 2 ** 31 - 1
	) {
		throw new Error("timeoutMs must be a positive integer within Node's timer range.");
	}
	const environment = createReportExportEnvironment(options.task);
	const startedAt = new Date().toISOString();
	const startTick = performance.now();
	let session: AgentSession | undefined;
	let unsubscribe: (() => void) | undefined;
	let beforeRunEntryId: string | null = null;
	let lastAssistant: AssistantMessage | undefined;
	let failure: string | undefined;
	let verdict: ReportExportVerdict | undefined;
	let toolAttempts = 0;
	let admittedToolAttempts = 0;
	let toolExecutions = 0;
	let toolErrors = 0;
	const control: { reason: BudgetReason | null; abortWait: Promise<void> | null } = { reason: null, abortWait: null };

	function stopForBudget(reason: BudgetReason): void {
		if (control.reason !== null) return;
		control.reason = reason;
		// abort() sets the signal synchronously; awaiting it inside an event handler would deadlock.
		if (session) control.abortWait = session.abort();
	}

	const tools = environment.tools.map<ToolDefinition>((tool) => ({
		...tool,
		executionMode: "sequential",
		execute: (...args) => {
			if (control.reason !== null) throw new Error("The task budget is exhausted.");
			toolExecutions++;
			return tool.execute(...args);
		},
	}));
	const timer = setTimeout(() => stopForBudget("timeout"), options.budget.timeoutMs);
	try {
		session = await options.createSession(tools);
		// Evaluation isolation: resumed messages or usage would leak history and inflate the run's totals.
		if (session.messages.length > 0 || session.sessionManager.getEntries().some((entry) => entry.type === "usage")) {
			throw new Error("The task runner requires a fresh session without prior messages or usage.");
		}
		// Unknown tools also need sequential handling, even when a batch contains no registered tool.
		session.agent.toolExecution = "sequential";
		unsubscribe = session.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				toolAttempts++;
				if (admittedToolAttempts >= options.budget.maxToolAttempts) stopForBudget("tool_attempts");
				else if (control.reason === null) admittedToolAttempts++;
			} else if (event.type === "tool_execution_end" && event.isError) {
				toolErrors++;
			} else if (event.type === "message_end" && event.message.role === "assistant") {
				lastAssistant = event.message;
			}
		});
		await session.bindExtensions({});
		beforeRunEntryId = session.sessionManager.getLeafId();
		if (control.reason === null) {
			const prompt = [
				`Download the ${options.task.month} report.`,
				'Return only JSON: {"status":"downloaded","fileId":"...","month":"...","csv":"..."}, or {"status":"failed","reason":"..."} using the observed failure reason.',
				...(options.background ? [`Prior task information:\n${options.background}`] : []),
			].join("\n\n");
			await session.prompt(prompt, { expandPromptTemplates: false });
		}
		await control.abortWait;
		await session.waitForIdle();
		clearTimeout(timer);
		if (control.reason === null) {
			if (!lastAssistant || lastAssistant.stopReason === "error" || lastAssistant.stopReason === "aborted") {
				failure = lastAssistant?.errorMessage ?? "The task ended without a completed assistant response.";
			} else {
				verdict = environment.grade(session.getLastAssistantText() ?? "");
			}
		}
	} catch (error) {
		failure = error instanceof Error ? error.message : String(error);
		if (session) await session.abort();
	} finally {
		clearTimeout(timer);
		if (session) await session.waitForIdle();
		unsubscribe?.();
		session?.dispose();
	}

	const entries = session?.sessionManager.getEntries() ?? [];
	const summary = entries.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-run");
	const sessionFile = session?.sessionManager.getSessionFile();
	const base: ReportTaskRecord = {
		version: 1,
		id: randomUUID(),
		taskId: options.taskId,
		group: options.group,
		month: options.task.month,
		background: options.background,
		startedAt,
		budget: options.budget,
		model: session?.model ? { provider: session.model.provider, id: session.model.id } : null,
		source: session
			? {
					sessionId: session.sessionManager.getSessionId(),
					sessionFile: sessionFile && existsSync(sessionFile) ? sessionFile : null,
					beforeRunEntryId,
					sourceSummaryEntryId: summary?.id ?? null,
				}
			: null,
		finalResponse: session?.getLastAssistantText() ?? null,
		metrics: {
			durationMs: Math.round(performance.now() - startTick),
			toolAttempts,
			admittedToolAttempts,
			toolExecutions,
			toolErrors,
			usage: collectReportedUsage(
				entries,
				control.reason !== null || failure !== undefined ? "incomplete" : "reported",
			),
		},
	};
	let result: ReportTaskResult;
	if (control.reason !== null) result = { ...base, status: "budget_exceeded", reason: control.reason };
	else if (failure !== undefined) result = { ...base, status: "error", reason: failure };
	else if (verdict !== undefined) result = { ...base, status: "completed", verdict };
	else throw new Error("The task did not produce an outcome.");

	const directory = resolve(options.resultsDir);
	mkdirSync(directory, { recursive: true });
	const resultFile = join(directory, `${result.id}.json`);
	writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
	return { result, resultFile };
}

function collectReportedUsage(entries: SessionEntry[], status: ReportedUsage["status"]): ReportedUsage {
	const totals: ReportedUsage = {
		status,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { providerReported: 0, catalogEstimate: 0, total: 0 },
	};
	for (const entry of entries) {
		let usage: Usage | undefined;
		if (entry.type === "message" && (entry.message.role === "assistant" || entry.message.role === "toolResult")) {
			usage = entry.message.usage;
		} else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
			usage = entry.usage;
		}
		if (!usage) continue;
		totals.input += usage.input;
		totals.output += usage.output;
		totals.cacheRead += usage.cacheRead;
		totals.cacheWrite += usage.cacheWrite;
		if (usage.cost.totalFromProvider === true) totals.cost.providerReported += usage.cost.total;
		else totals.cost.catalogEstimate += usage.cost.total;
	}
	// Reasoning tokens are already a subset of output; do not add them again.
	totals.totalTokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
	totals.cost.total = totals.cost.providerReported + totals.cost.catalogEstimate;
	return totals;
}
