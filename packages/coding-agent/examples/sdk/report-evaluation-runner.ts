/** Compares A/B/C on one fixed task and charges reflection generation once to C. */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { ReportSessionRequests } from "./deepseek-report-sessions.ts";
import { readReportEvaluationTask } from "./report-evaluation-tasks.ts";
import { readReportTaskBackgrounds } from "./report-task-backgrounds.ts";
import { defaultReportTaskBudget, type ReportTaskResult, runReportTask } from "./report-task-runner.ts";

export interface ReportEvaluationOptions {
	taskFile: string;
	taskId: string;
	backgroundFile: string;
	resultsDir: string;
	configuration: {
		model: { provider: string; id: string; api: string; baseUrl: string };
		thinkingLevel: "off";
		maxOutputTokensPerRequest: number;
	};
	/** Uses the same request policy for fresh sessions; null means transport request telemetry is unavailable. */
	createSession(
		tools: ToolDefinition[],
		group: "A" | "B" | "C",
	): Promise<{ session: AgentSession; requests: ReportSessionRequests | null }>;
}

interface EvaluationRun {
	group: "A" | "B" | "C";
	resultFile: string;
	result: ReportTaskResult;
	requests: ReportSessionRequests | null;
	totals: {
		usageStatus: "reported" | "incomplete";
		evaluationTokens: number;
		reflectionTokens: number;
		totalTokens: number;
		evaluationCost: number;
		reflectionCost: number;
		providerReportedCost: number;
		catalogEstimatedCost: number;
		totalCost: number;
	};
}

/** Pins both input snapshots before running three isolated sessions and persists results even when a group fails. */
export async function runReportEvaluation(options: ReportEvaluationOptions) {
	const task = readReportEvaluationTask(options.taskFile, options.taskId);
	const backgroundFile = resolve(options.backgroundFile);
	const backgroundBytes = readFileSync(backgroundFile);
	const bundle = readReportTaskBackgrounds(backgroundFile);
	// File boundary: the fingerprint must identify the exact bundle that passed source and evidence validation.
	if (!isDeepStrictEqual(JSON.parse(backgroundBytes.toString("utf8")), bundle)) {
		throw new Error("The background file changed while it was being loaded.");
	}
	if (!bundle.reflectionRecord) {
		throw new Error("Comparison accounting requires a model reflection record; scripted backgrounds are unpriced.");
	}
	const reflection = readReflectionCharge(bundle.reflectionRecord);
	const startedAt = new Date().toISOString();
	const runs: EvaluationRun[] = [];
	for (const group of ["A", "B", "C"] as const) {
		console.log(`Evaluation ${task.definition.id}: group ${group}`);
		let requests: ReportSessionRequests | null = null;
		const { result, resultFile } = await runReportTask({
			taskId: task.definition.id,
			group,
			task: task.definition.task,
			background: bundle.backgrounds[group],
			budget: defaultReportTaskBudget,
			resultsDir: join(options.resultsDir, "tasks"),
			createSession: async (tools) => {
				const created = await options.createSession(tools, group);
				requests = created.requests;
				return created.session;
			},
		});
		const usage = result.metrics.usage;
		const reflectionTokens = group === "C" ? reflection.usage.totalTokens : 0;
		const reflectionCost = group === "C" ? reflection.usage.cost.total : 0;
		const providerReportedCost =
			usage.cost.providerReported + (group === "C" ? reflection.usage.cost.providerReported : 0);
		const catalogEstimatedCost =
			usage.cost.catalogEstimate + (group === "C" ? reflection.usage.cost.catalogEstimate : 0);
		runs.push({
			group,
			resultFile,
			result,
			requests,
			totals: {
				usageStatus: usage.status,
				evaluationTokens: usage.totalTokens,
				reflectionTokens,
				totalTokens: usage.totalTokens + reflectionTokens,
				evaluationCost: usage.cost.total,
				reflectionCost,
				providerReportedCost,
				catalogEstimatedCost,
				totalCost: providerReportedCost + catalogEstimatedCost,
			},
		});
	}
	const result = {
		version: 1,
		id: randomUUID(),
		startedAt,
		task,
		background: {
			file: backgroundFile,
			sha256: createHash("sha256").update(backgroundBytes).digest("hex"),
			bundle,
		},
		configuration: options.configuration,
		budget: defaultReportTaskBudget,
		order: ["A", "B", "C"],
		costScope: "evaluation_plus_one_reflection",
		reflection,
		runs,
	};
	const directory = resolve(options.resultsDir);
	mkdirSync(directory, { recursive: true });
	const resultFile = join(directory, `${result.id}.json`);
	writeFileSync(resultFile, `${JSON.stringify(result, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
	return { result, resultFile };
}

function readReflectionCharge(reference: { file: string; id: string; sha256: string }) {
	const bytes = readFileSync(reference.file);
	if (createHash("sha256").update(bytes).digest("hex") !== reference.sha256) {
		throw new Error("The reflection record changed before its cost could be read.");
	}
	const record: unknown = JSON.parse(bytes.toString("utf8"));
	// File boundary: the background reader checks evidence; this schema checks the additional billing fields consumed here.
	const schema = Type.Object({
		id: Type.Literal(reference.id),
		metrics: Type.Object({ usageStatus: Type.Literal("reported") }),
		response: Type.Object({
			usage: Type.Object({
				input: Type.Integer({ minimum: 0 }),
				output: Type.Integer({ minimum: 0 }),
				cacheRead: Type.Integer({ minimum: 0 }),
				cacheWrite: Type.Integer({ minimum: 0 }),
				cost: Type.Object({
					total: Type.Number({ minimum: 0 }),
					totalFromProvider: Type.Optional(Type.Boolean()),
				}),
			}),
		}),
	});
	if (!Check(schema, record)) throw new Error("Reflection accounting requires complete, non-negative usage and cost.");
	const usage = record.response.usage;
	return {
		record: reference,
		usage: {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: usage.cacheWrite,
			totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
			cost: {
				providerReported: usage.cost.totalFromProvider === true ? usage.cost.total : 0,
				catalogEstimate: usage.cost.totalFromProvider === true ? 0 : usage.cost.total,
				total: usage.cost.total,
			},
		},
	};
}
