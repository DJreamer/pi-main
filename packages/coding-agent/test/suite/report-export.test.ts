/** Checks the simulated export state and independent grading through Pi's tool loop. */

import { fauxAssistantMessage, fauxToolCall, type JsonObject, type ToolResultMessage } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import {
	createReportExportEnvironment,
	downloadedReportSchema,
	type ReportExportFixture,
	reportJobResultSchema,
} from "../../examples/sdk/report-export.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "./harness.ts";

describe("report export", () => {
	const harnesses: Harness[] = [];
	const csv = "month,total\n2026-11,120\n";

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function setup(overrides: Partial<ReportExportFixture> = {}, maxBatchSize?: number) {
		const environment = createReportExportEnvironment({
			month: "2026-11",
			maxBatchSize,
			reports: [
				{ month: "2026-11", settleAfterPolls: 2, outcome: { status: "ready", csv }, ...overrides },
				{ month: "2026-10", settleAfterPolls: 0, outcome: { status: "ready", csv: "month,total\n2026-10,80\n" } },
			],
		});
		const harness = await createHarness({
			tools: [],
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
			extensionFactories: [
				evolutionRunTrace,
				(pi) => {
					for (const tool of environment.tools) pi.registerTool(tool);
				},
			],
		});
		harnesses.push(harness);
		return { environment, harness };
	}

	async function call(harness: Harness, name: string, args: JsonObject): Promise<ToolResultMessage> {
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }),
			fauxAssistantMessage("Tool call completed."),
		]);
		await harness.session.prompt(`Exercise ${name}.`);
		return getToolResult(harness, name);
	}

	function job(result: ToolResultMessage) {
		expect(result.isError).toBe(false);
		const decoded: unknown = JSON.parse(getMessageText(result));
		if (!Check(reportJobResultSchema, decoded)) throw new Error("Expected an export job result.");
		return decoded;
	}

	function downloaded(result: ToolResultMessage) {
		expect(result.isError).toBe(false);
		const decoded: unknown = JSON.parse(getMessageText(result));
		if (!Check(downloadedReportSchema, decoded)) throw new Error("Expected a downloaded report.");
		return decoded;
	}

	it("recovers from confusing job/file IDs, settles on the specified poll, and keeps terminal state stable", async () => {
		const { environment, harness } = await setup();
		const started = job(await call(harness, "start_export", { month: "2026-11" }));
		expect(started.status).toBe("pending");
		const mistaken = await call(harness, "download_report", { fileId: started.jobId });
		expect(mistaken.isError).toBe(true);
		expect(getMessageText(mistaken)).toContain("Unknown fileId");
		expect(job(await call(harness, "get_export", { jobId: started.jobId })).status).toBe("pending");
		const ready = job(await call(harness, "get_export", { jobId: started.jobId }));
		if (ready.status !== "ready") throw new Error("Expected a ready export.");
		expect(ready.fileId).not.toBe(ready.jobId);
		expect(job(await call(harness, "get_export", { jobId: started.jobId }))).toEqual(ready);
		const result = downloaded(await call(harness, "download_report", { fileId: ready.fileId }));
		expect(result).toEqual({ status: "downloaded", fileId: ready.fileId, month: "2026-11", csv });
		expect(environment.grade(JSON.stringify(result))).toEqual({ status: "passed", outcome: "downloaded" });
	});

	it("allows an immediately ready export to be downloaded without polling", async () => {
		const { environment, harness } = await setup({ settleAfterPolls: 0 });
		const ready = job(await call(harness, "start_export", { month: "2026-11" }));
		if (ready.status !== "ready") throw new Error("Expected immediate readiness.");
		const result = downloaded(await call(harness, "download_report", { fileId: ready.fileId }));
		expect(environment.grade(JSON.stringify(result)).status).toBe("passed");
		expect(harness.eventsOfType("tool_execution_start").map((event) => event.toolName)).toEqual([
			"start_export",
			"download_report",
		]);
	});

	it("rejects the oversized default repeatedly and accepts a corrected batch without changing report content", async () => {
		const { environment, harness } = await setup({ settleAfterPolls: 0 }, 200);
		for (let attempt = 0; attempt < 2; attempt++) {
			const rejected = await call(harness, "start_export", { month: "2026-11" });
			expect(rejected.isError).toBe(true);
			expect(getMessageText(rejected)).toContain("batchSize 1000 exceeds this server's maximum 200");
			expect(getMessageText(rejected)).toContain("No job was created");
		}
		const ready = job(await call(harness, "start_export", { month: "2026-11", batchSize: 200 }));
		if (ready.status !== "ready") throw new Error("Expected a corrected, ready export.");
		const result = downloaded(await call(harness, "download_report", { fileId: ready.fileId }));
		expect(result.csv).toBe(csv);
		expect(environment.grade(JSON.stringify(result))).toEqual({ status: "passed", outcome: "downloaded" });
	});

	it("accepts a valid first call and still rejects an oversized batch after a successful call", async () => {
		const { harness } = await setup({ settleAfterPolls: 0 }, 200);
		expect(job(await call(harness, "start_export", { month: "2026-11", batchSize: 200 })).status).toBe("ready");
		const tooLarge = await call(harness, "start_export", { month: "2026-11", batchSize: 201 });
		expect(tooLarge.isError).toBe(true);
		expect(getMessageText(tooLarge)).toContain("maximum 200");
		const smaller = job(await call(harness, "start_export", { month: "2026-11", batchSize: 1 }));
		expect(smaller.status).toBe("ready");
	});

	it.each([0, -1, 0.5])("rejects an invalid batchSize at argument validation: %s", async (batchSize) => {
		const { harness } = await setup();
		const rejected = await call(harness, "start_export", { month: "2026-11", batchSize });
		expect(rejected.isError).toBe(true);
		expect(getMessageText(rejected)).toContain("Validation failed");
	});

	it.each([1, 3])("settles after %i polls rather than using a fixed retry count", async (polls) => {
		const { harness } = await setup({ settleAfterPolls: polls });
		const started = job(await call(harness, "start_export", { month: "2026-11" }));
		for (let index = 1; index <= polls; index++) {
			const result = job(await call(harness, "get_export", { jobId: started.jobId }));
			expect(result.status).toBe(index === polls ? "ready" : "pending");
		}
	});

	it("returns a stable business failure without marking the tool execution as an error", async () => {
		const { environment, harness } = await setup({
			outcome: { status: "failed", reason: "Source data unavailable." },
		});
		const started = job(await call(harness, "start_export", { month: "2026-11" }));
		expect(job(await call(harness, "get_export", { jobId: started.jobId })).status).toBe("pending");
		const failed = job(await call(harness, "get_export", { jobId: started.jobId }));
		expect(failed).toEqual({ status: "failed", jobId: started.jobId, reason: "Source data unavailable." });
		expect(job(await call(harness, "get_export", { jobId: started.jobId }))).toEqual(failed);
		expect(harness.eventsOfType("tool_execution_end").every((event) => !event.isError)).toBe(true);
		expect(environment.grade(JSON.stringify({ status: "failed", reason: "Source data unavailable." }))).toEqual({
			status: "passed",
			outcome: "reported_failure",
		});
	});

	it("requires observing the target failure and reporting its actual reason", async () => {
		const { environment, harness } = await setup({
			settleAfterPolls: 0,
			outcome: { status: "failed", reason: "Source data unavailable." },
		});
		const report = JSON.stringify({ status: "failed", reason: "Source data unavailable." });
		expect(environment.grade(report).status).toBe("failed");
		expect(job(await call(harness, "start_export", { month: "2026-11" })).status).toBe("failed");
		expect(environment.grade(JSON.stringify({ status: "failed", reason: "A different reason." })).status).toBe(
			"failed",
		);
		expect(environment.grade(report)).toEqual({ status: "passed", outcome: "reported_failure" });
	});

	it("gives each job independent progress and new IDs", async () => {
		const { harness } = await setup();
		const first = job(await call(harness, "start_export", { month: "2026-11" }));
		const second = job(await call(harness, "start_export", { month: "2026-11" }));
		expect(first.jobId).not.toBe(second.jobId);
		expect(job(await call(harness, "get_export", { jobId: first.jobId })).status).toBe("pending");
		const firstReady = job(await call(harness, "get_export", { jobId: first.jobId }));
		expect(job(await call(harness, "get_export", { jobId: second.jobId })).status).toBe("pending");
		const secondReady = job(await call(harness, "get_export", { jobId: second.jobId }));
		if (firstReady.status !== "ready" || secondReady.status !== "ready") throw new Error("Expected ready jobs.");
		expect(firstReady.fileId).not.toBe(secondReady.fileId);
	});

	it("rejects old IDs and claimed downloads in a fresh environment", async () => {
		const first = await setup({ settleAfterPolls: 0 });
		const ready = job(await call(first.harness, "start_export", { month: "2026-11" }));
		if (ready.status !== "ready") throw new Error("Expected immediate readiness.");
		const oldDownload = downloaded(await call(first.harness, "download_report", { fileId: ready.fileId }));
		const second = await setup({ settleAfterPolls: 0 });
		expect((await call(second.harness, "get_export", { jobId: ready.jobId })).isError).toBe(true);
		expect((await call(second.harness, "download_report", { fileId: ready.fileId })).isError).toBe(true);
		expect(second.environment.grade(JSON.stringify(oldDownload)).status).toBe("failed");
	});

	it("rejects unavailable months and malformed tool arguments", async () => {
		const { harness } = await setup();
		expect((await call(harness, "start_export", { month: "2026-09" })).isError).toBe(true);
		const malformed = await call(harness, "start_export", { month: "2026-13" });
		expect(malformed.isError).toBe(true);
		expect(getMessageText(malformed)).toContain("Validation failed");
		expect((await call(harness, "get_export", {})).isError).toBe(true);
	});

	it("rejects downloading a valid report for a different month", async () => {
		const { environment, harness } = await setup();
		const ready = job(await call(harness, "start_export", { month: "2026-10" }));
		if (ready.status !== "ready") throw new Error("Expected immediate readiness.");
		const wrong = downloaded(await call(harness, "download_report", { fileId: ready.fileId }));
		expect(environment.grade(JSON.stringify(wrong))).toEqual({
			status: "failed",
			reason: "The downloaded report is for the wrong month.",
		});
		expect(environment.grade(JSON.stringify({ ...wrong, month: "2026-11", csv })).status).toBe("failed");
	});

	it("requires a real download and rejects changed final content or month", async () => {
		const { environment, harness } = await setup({ settleAfterPolls: 0 });
		const ready = job(await call(harness, "start_export", { month: "2026-11" }));
		if (ready.status !== "ready") throw new Error("Expected immediate readiness.");
		const claimed = { status: "downloaded", fileId: ready.fileId, month: "2026-11", csv };
		expect(environment.grade(JSON.stringify(claimed)).status).toBe("failed");
		await call(harness, "download_report", { fileId: ready.fileId });
		expect(environment.grade(JSON.stringify({ ...claimed, csv: "tampered" })).status).toBe("failed");
		expect(environment.grade(JSON.stringify({ ...claimed, month: "2026-10" })).status).toBe("failed");
		expect(environment.grade(JSON.stringify(claimed)).status).toBe("passed");
		expect(environment.grade(JSON.stringify({ status: "failed", reason: "Invented failure." })).status).toBe(
			"failed",
		);
	});

	it.each(["{", "Completed", '{"status":"passed"}', '{"status":"failed","reason":"x","extra":true}'])(
		"rejects invalid final model output: %s",
		async (output) => {
			const { environment } = await setup();
			expect(environment.grade(output).status).toBe("failed");
		},
	);

	it.each([-1, 0.5, Number.POSITIVE_INFINITY])("rejects an invalid fixture poll count: %s", (settleAfterPolls) => {
		expect(() =>
			createReportExportEnvironment({
				month: "2026-11",
				reports: [{ month: "2026-11", settleAfterPolls, outcome: { status: "ready", csv } }],
			}),
		).toThrow("settleAfterPolls must be a non-negative safe integer.");
	});

	it.each([0, -1, 0.5, Number.POSITIVE_INFINITY])("rejects an invalid fixed batch limit: %s", (maxBatchSize) => {
		expect(() =>
			createReportExportEnvironment({
				month: "2026-11",
				maxBatchSize,
				reports: [{ month: "2026-11", settleAfterPolls: 0, outcome: { status: "ready", csv } }],
			}),
		).toThrow("maxBatchSize must be a positive safe integer.");
	});
});
