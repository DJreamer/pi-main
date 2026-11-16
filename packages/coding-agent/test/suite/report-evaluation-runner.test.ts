/** Checks isolated A/B/C execution, pinned inputs, and one reflection charge using only the faux provider. */

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { type ReportEvaluationOptions, runReportEvaluation } from "../../examples/sdk/report-evaluation-runner.ts";
import { reportEvaluationTasks } from "../../examples/sdk/report-evaluation-tasks.ts";
import { downloadedReportSchema, reportJobResultSchema } from "../../examples/sdk/report-export.ts";
import { runReportReflection } from "../../examples/sdk/report-run-reflection.ts";
import { buildReportTaskBackgroundsFromReflectionFile } from "../../examples/sdk/report-task-backgrounds.ts";
import { defaultReportTaskBudget, runReportTask } from "../../examples/sdk/report-task-runner.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("report evaluation runner", () => {
	const roots: string[] = [];
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		for (const root of roots.splice(0)) {
			const target = resolve(root);
			// Recursive cleanup removes only roots this suite created in the system temp directory.
			if (dirname(target) !== resolve(tmpdir()) || !basename(target).startsWith("pi-report-comparison-")) {
				throw new Error("Refusing to remove an unexpected test directory.");
			}
			rmSync(target, { recursive: true, force: true });
		}
	});

	async function taskSession(root: string, tools: ToolDefinition[], onPrompt: (prompt: string) => void) {
		const harness = await createHarness({
			tools: [],
			sessionManager: SessionManager.create(root, join(root, "sessions")),
			settings: { retry: { enabled: false }, compaction: { enabled: false }, cacheWarming: "off" },
			extensionFactories: [
				evolutionRunTrace,
				(pi) => {
					for (const tool of tools) pi.registerTool(tool);
				},
			],
		});
		harnesses.push(harness);
		const step: FauxResponseStep = (context) => {
			const last = context.messages.at(-1);
			if (last?.role === "user") {
				const prompt = getMessageText(last);
				onPrompt(prompt);
				const month = /^Download the (\d{4}-\d{2}) report\./.exec(prompt)?.[1];
				if (!month) throw new Error("Expected the requested month in the task prompt.");
				return fauxAssistantMessage([fauxToolCall("start_export", { month })], { stopReason: "toolUse" });
			}
			if (last?.role !== "toolResult" || last.isError) throw new Error("Expected a successful tool result.");
			const value: unknown = JSON.parse(getMessageText(last));
			if (Check(downloadedReportSchema, value)) return fauxAssistantMessage(JSON.stringify(value));
			if (!Check(reportJobResultSchema, value) || value.status !== "ready") {
				throw new Error("Expected an immediately ready report.");
			}
			return fauxAssistantMessage([fauxToolCall("download_report", { fileId: value.fileId })], {
				stopReason: "toolUse",
			});
		};
		harness.setResponses([step, step, step]);
		return harness.session;
	}

	async function createFixture() {
		const root = mkdtempSync(join(tmpdir(), "pi-report-comparison-"));
		roots.push(root);
		const learning = await runReportTask({
			taskId: "comparison-learning-source",
			group: "A",
			task: {
				month: "2026-09",
				reports: [
					{
						month: "2026-09",
						settleAfterPolls: 0,
						outcome: { status: "ready", csv: "month,total\n2026-09,73\n" },
					},
				],
			},
			background: "",
			budget: defaultReportTaskBudget,
			resultsDir: join(root, "learning"),
			createSession: (tools) => taskSession(root, tools, () => {}),
		});
		expect(learning.result).toMatchObject({ status: "completed", verdict: { status: "passed" } });
		const reflectionHarness = await createHarness({ tools: [] });
		harnesses.push(reflectionHarness);
		reflectionHarness.setResponses([
			fauxAssistantMessage(JSON.stringify({ status: "none", reason: "All calls succeeded without correction." })),
		]);
		const runtime = reflectionHarness.session.modelRuntime;
		const complete = runtime.completeSimple.bind(runtime);
		vi.spyOn(runtime, "completeSimple").mockImplementationOnce(async (model, context, options) => {
			const response = await complete(model, context, options);
			// Faux costs are zero; a billed total makes omission or repeated reflection charges observable.
			return {
				...response,
				usage: { ...response.usage, cost: { ...response.usage.cost, total: 0.25, totalFromProvider: true } },
			};
		});
		const reflection = await runReportReflection({
			learningResultFile: learning.resultFile,
			modelRuntime: runtime,
			model: reflectionHarness.getModel(),
			resultsDir: join(root, "reflections"),
		});
		const bundle = buildReportTaskBackgroundsFromReflectionFile(reflection.resultFile);
		const taskFile = join(root, "tasks.json");
		const backgroundFile = join(root, "backgrounds.json");
		writeFileSync(taskFile, JSON.stringify({ version: 1, tasks: reportEvaluationTasks }));
		writeFileSync(backgroundFile, JSON.stringify(bundle));
		const prompts: { group: string; text: string }[] = [];
		const createdGroups: string[] = [];
		const model = reflectionHarness.getModel();
		const options: ReportEvaluationOptions = {
			taskFile,
			taskId: "report-eval-2026-12-immediate",
			backgroundFile,
			resultsDir: join(root, "comparisons"),
			configuration: {
				model: { provider: model.provider, id: model.id, api: model.api, baseUrl: model.baseUrl },
				thinkingLevel: "off",
				maxOutputTokensPerRequest: 512,
			},
			createSession: async (tools, group) => {
				createdGroups.push(group);
				const session = await taskSession(root, tools, (text) => prompts.push({ group, text }));
				return { session, requests: null };
			},
		};
		return { options, bundle, prompts, createdGroups, reflection, reflectionHarness };
	}

	it("runs one target in fresh sessions, changes only background text, and charges none generation once to C", async () => {
		const fixture = await createFixture();
		const { result, resultFile } = await runReportEvaluation(fixture.options);
		expect(fixture.createdGroups).toEqual(["A", "B", "C"]);
		expect(result.runs).toHaveLength(3);
		expect(new Set(result.runs.map((run) => run.result.source?.sessionId)).size).toBe(3);
		const downloadedFiles: string[] = [];
		for (const run of result.runs) {
			expect(run.result).toMatchObject({
				taskId: fixture.options.taskId,
				month: "2026-12",
				budget: defaultReportTaskBudget,
				background: fixture.bundle.backgrounds[run.group],
				status: "completed",
				verdict: { status: "passed", outcome: "downloaded" },
				metrics: { toolAttempts: 2, toolErrors: 0 },
			});
			const downloaded: unknown = JSON.parse(run.result.finalResponse ?? "null");
			if (!Check(downloadedReportSchema, downloaded)) throw new Error("Expected a downloaded report.");
			downloadedFiles.push(downloaded.fileId);
			expect(JSON.parse(readFileSync(run.resultFile, "utf8"))).toEqual(run.result);
		}
		expect(new Set(downloadedFiles).size).toBe(3);
		const [a, b, c] = fixture.prompts;
		expect(a.text).toBe(c.text);
		expect(b.text).toBe(`${a.text}\n\nPrior task information:\n${fixture.bundle.backgrounds.B}`);
		for (const { text } of fixture.prompts) {
			expect(text).not.toContain(fixture.bundle.source.sourceSummaryEntryId);
			expect(text).not.toContain(fixture.reflection.resultFile);
			expect(text).not.toContain("2026-12,142");
			expect(text).not.toContain("settleAfterPolls");
		}
		expect(result.runs.map((run) => run.totals.reflectionCost)).toEqual([0, 0, 0.25]);
		expect(result.runs[2].totals).toMatchObject({
			totalCost: 0.25,
			providerReportedCost: 0.25,
			catalogEstimatedCost: 0,
		});
		expect(result.runs[2].totals.reflectionTokens).toBeGreaterThan(0);
		expect(result.runs[2].totals.totalTokens).toBe(
			result.runs[2].totals.evaluationTokens + result.runs[2].totals.reflectionTokens,
		);
		expect(fixture.reflectionHarness.faux.state.callCount).toBe(1);
		expect(result.task.sha256).toBe(
			createHash("sha256").update(readFileSync(fixture.options.taskFile)).digest("hex"),
		);
		expect(JSON.parse(readFileSync(resultFile, "utf8"))).toEqual(result);
	});

	it("uses the pinned inputs for later groups even if the original files change during A", async () => {
		const fixture = await createFixture();
		const factory = fixture.options.createSession;
		fixture.options.createSession = async (tools, group) => {
			const created = await factory(tools, group);
			if (group === "A") {
				writeFileSync(fixture.options.taskFile, "changed task file");
				writeFileSync(fixture.options.backgroundFile, "changed background file");
			}
			return created;
		};
		const { result } = await runReportEvaluation(fixture.options);
		expect(result.background.bundle).toEqual(fixture.bundle);
		expect(
			result.runs.every((run) => run.result.status === "completed" && run.result.verdict.status === "passed"),
		).toBe(true);
	});

	it.each(["invalid-json", "new-version", "changed-fixture", "unknown-task"])(
		"rejects %s before creating any evaluation session",
		async (invalid) => {
			const fixture = await createFixture();
			if (invalid === "invalid-json") writeFileSync(fixture.options.taskFile, "not JSON");
			else if (invalid === "new-version") {
				writeFileSync(fixture.options.taskFile, JSON.stringify({ version: 2, tasks: reportEvaluationTasks }));
			} else if (invalid === "changed-fixture") {
				writeFileSync(
					fixture.options.taskFile,
					JSON.stringify({ version: 1, tasks: reportEvaluationTasks.slice(1) }),
				);
			} else fixture.options.taskId = "unknown-task";
			await expect(runReportEvaluation(fixture.options)).rejects.toThrow();
			expect(fixture.createdGroups).toEqual([]);
		},
	);

	it("refuses unpriced scripted backgrounds instead of silently charging zero for reflection", async () => {
		const fixture = await createFixture();
		const { reflectionRecord: _reference, ...scripted } = fixture.bundle;
		writeFileSync(fixture.options.backgroundFile, JSON.stringify(scripted));
		await expect(runReportEvaluation(fixture.options)).rejects.toThrow("requires a model reflection record");
		expect(fixture.createdGroups).toEqual([]);
	});

	it.each(["incomplete", "negative-cost"])("rejects %s reflection accounting before evaluation", async (invalid) => {
		const fixture = await createFixture();
		const record = fixture.reflection.result;
		if (record.status !== "accepted" || record.response === null) throw new Error("Expected accepted reflection.");
		const changed = {
			...record,
			metrics: { ...record.metrics, usageStatus: invalid === "incomplete" ? "incomplete" : "reported" },
			response: {
				...record.response,
				usage: {
					...record.response.usage,
					cost: { ...record.response.usage.cost, total: invalid === "negative-cost" ? -1 : 0.25 },
				},
			},
		};
		writeFileSync(fixture.reflection.resultFile, JSON.stringify(changed));
		const bundle = buildReportTaskBackgroundsFromReflectionFile(fixture.reflection.resultFile);
		writeFileSync(fixture.options.backgroundFile, JSON.stringify(bundle));
		await expect(runReportEvaluation(fixture.options)).rejects.toThrow("complete, non-negative usage and cost");
		expect(fixture.createdGroups).toEqual([]);
	});

	it("retains a failed group's incomplete usage and continues with the independent C run", async () => {
		const fixture = await createFixture();
		const factory = fixture.options.createSession;
		fixture.options.createSession = async (tools, group) => {
			if (group === "B") throw new Error("Scripted session setup failure.");
			return factory(tools, group);
		};
		const { result, resultFile } = await runReportEvaluation(fixture.options);
		expect(result.runs.map((run) => run.result.status)).toEqual(["completed", "error", "completed"]);
		expect(result.runs[1].result).toMatchObject({ status: "error", reason: "Scripted session setup failure." });
		expect(result.runs[1].totals.usageStatus).toBe("incomplete");
		expect(result.runs[2].totals.reflectionCost).toBe(0.25);
		expect(JSON.parse(readFileSync(resultFile, "utf8"))).toEqual(result);
	});
});
