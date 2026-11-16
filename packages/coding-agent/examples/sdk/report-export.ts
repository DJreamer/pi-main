/** Simulates report-export tools and grades results against private task fixtures. */

import { randomUUID } from "node:crypto";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

export interface ReportExportFixture {
	month: string;
	settleAfterPolls: number;
	outcome: { status: "ready"; csv: string } | { status: "failed"; reason: string };
}

export interface ReportExportTask {
	month: string;
	reports: ReportExportFixture[];
	/** Fixed service limit; omitted tasks accept the client's default batch of 1000. */
	maxBatchSize?: number;
}

export const reportJobResultSchema = Type.Union([
	Type.Object({ status: Type.Literal("pending"), jobId: Type.String() }, { additionalProperties: false }),
	Type.Object(
		{ status: Type.Literal("ready"), jobId: Type.String(), fileId: Type.String() },
		{ additionalProperties: false },
	),
	Type.Object(
		{ status: Type.Literal("failed"), jobId: Type.String(), reason: Type.String() },
		{ additionalProperties: false },
	),
]);

export const downloadedReportSchema = Type.Object(
	{ status: Type.Literal("downloaded"), fileId: Type.String(), month: Type.String(), csv: Type.String() },
	{ additionalProperties: false },
);

export type ReportJobResult = Static<typeof reportJobResultSchema>;
export type DownloadedReport = Static<typeof downloadedReportSchema>;
export type ReportExportVerdict =
	| { status: "passed"; outcome: "downloaded" | "reported_failure" }
	| { status: "failed"; reason: string };

export interface ReportExportEnvironment {
	tools: ToolDefinition[];
	grade(finalResponse: string): ReportExportVerdict;
}

interface ExportJob {
	report: ReportExportFixture;
	remainingPolls: number;
	result: ReportJobResult;
}

/** Creates isolated job/file state and a grader that cannot be called through the tools. */
export function createReportExportEnvironment(task: ReportExportTask): ReportExportEnvironment {
	const maxBatchSize = task.maxBatchSize ?? 1000;
	// Fixture policy: the simulated service accepts a positive, exact batch-size limit.
	if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize <= 0) {
		throw new Error("maxBatchSize must be a positive safe integer.");
	}
	const reports = new Map<string, ReportExportFixture>();
	for (const report of task.reports) {
		// Fixture policy: a finite non-negative poll count and one report per month.
		if (!Number.isSafeInteger(report.settleAfterPolls) || report.settleAfterPolls < 0) {
			throw new Error("settleAfterPolls must be a non-negative safe integer.");
		}
		if (reports.has(report.month)) throw new Error("Report fixture months must be unique.");
		reports.set(report.month, report);
	}
	const expected = reports.get(task.month);
	if (!expected) throw new Error("The requested month must have a report fixture.");

	const jobs = new Map<string, ExportJob>();
	const files = new Map<string, DownloadedReport>();
	const downloads = new Map<string, DownloadedReport>();
	let observedTargetFailure = false;

	function settle(jobId: string, report: ReportExportFixture): ReportJobResult {
		if (report.outcome.status === "failed") {
			return { status: "failed", jobId, reason: report.outcome.reason };
		}
		const fileId = `file-${randomUUID()}`;
		files.set(fileId, { status: "downloaded", fileId, month: report.month, csv: report.outcome.csv });
		return { status: "ready", jobId, fileId };
	}

	function observe(job: ExportJob): ReportJobResult {
		if (job.report.month === task.month && job.result.status === "failed") observedTargetFailure = true;
		return job.result;
	}

	const tools = [
		defineTool({
			name: "start_export",
			label: "Start export",
			description:
				"Start a monthly report export. Returns a job ID and pending, ready, or failed status. The client defaults batchSize to 1000. Some servers enforce a smaller limit; an oversized batch returns a tool error before creating a job.",
			parameters: Type.Object({
				month: Type.String({ pattern: "^[0-9]{4}-(0[1-9]|1[0-2])$" }),
				batchSize: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
			}),
			execute: async (_id, params) => {
				const report = reports.get(params.month);
				if (!report) throw new Error(`No report is available for ${params.month}.`);
				const batchSize = params.batchSize ?? 1000;
				if (batchSize > maxBatchSize) {
					throw new Error(
						`BATCH_SIZE_TOO_LARGE: batchSize ${batchSize} exceeds this server's maximum ${maxBatchSize}. Retry start_export with batchSize <= ${maxBatchSize}. No job was created.`,
					);
				}
				const jobId = `job-${randomUUID()}`;
				const job: ExportJob = {
					report,
					remainingPolls: report.settleAfterPolls,
					result: report.settleAfterPolls === 0 ? settle(jobId, report) : { status: "pending", jobId },
				};
				jobs.set(jobId, job);
				return toolResult(observe(job));
			},
		}),
		defineTool({
			name: "get_export",
			label: "Get export",
			description: "Query a job ID. Each query advances one simulated poll; ready results include a file ID.",
			parameters: Type.Object({ jobId: Type.String({ minLength: 1 }) }),
			execute: async (_id, params) => {
				const job = jobs.get(params.jobId);
				if (!job) throw new Error("Unknown jobId. Use the jobId returned by start_export in this session.");
				if (job.result.status === "pending") {
					job.remainingPolls--;
					if (job.remainingPolls === 0) job.result = settle(params.jobId, job.report);
				}
				return toolResult(observe(job));
			},
		}),
		defineTool({
			name: "download_report",
			label: "Download report",
			description: "Download a ready report by its file ID. A job ID is not a file ID.",
			parameters: Type.Object({ fileId: Type.String({ minLength: 1 }) }),
			execute: async (_id, params) => {
				const file = files.get(params.fileId);
				if (!file) throw new Error("Unknown fileId. Use the fileId from a ready export in this session.");
				downloads.set(file.fileId, file);
				return toolResult(file);
			},
		}),
	];

	return {
		tools,
		grade(finalResponse) {
			// The final assistant text is model output, not trusted task evidence.
			let proposal: unknown;
			try {
				proposal = JSON.parse(finalResponse);
			} catch {
				return { status: "failed", reason: "The final response must be JSON." };
			}
			if (!Check(finalReportSchema, proposal)) {
				return { status: "failed", reason: "The final response must match the report-result schema." };
			}
			if (proposal.status === "failed") {
				if (
					expected.outcome.status !== "failed" ||
					!observedTargetFailure ||
					proposal.reason !== expected.outcome.reason
				) {
					return { status: "failed", reason: "The claimed failure does not match an observed target failure." };
				}
				return { status: "passed", outcome: "reported_failure" };
			}
			const downloaded = downloads.get(proposal.fileId);
			if (!downloaded) return { status: "failed", reason: "The reported file was not downloaded in this task." };
			if (proposal.month !== task.month || downloaded.month !== task.month) {
				return { status: "failed", reason: "The downloaded report is for the wrong month." };
			}
			if (
				expected.outcome.status !== "ready" ||
				downloaded.csv !== expected.outcome.csv ||
				proposal.csv !== expected.outcome.csv
			) {
				return { status: "failed", reason: "The reported content does not match the target report." };
			}
			return { status: "passed", outcome: "downloaded" };
		},
	};
}

function toolResult(result: ReportJobResult | DownloadedReport) {
	return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
}

const finalReportSchema = Type.Union([
	downloadedReportSchema,
	Type.Object({ status: Type.Literal("failed"), reason: Type.String() }, { additionalProperties: false }),
]);
