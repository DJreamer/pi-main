/** Creates isolated DeepSeek report sessions with one shared request policy. */

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { defaultReportTaskBudget } from "./report-task-runner.ts";

export interface ReportSessionRequests {
	prepared: number;
	responseStatuses: number[];
}

/** Loads normal credentials once; each factory call creates fresh resources, settings, and a persisted session. */
export async function createDeepSeekReportSessions(options: {
	cwd: string;
	artifactDir: string;
	recorderPath: string;
}) {
	const { cwd, artifactDir, recorderPath } = options;
	const agentDir = join(artifactDir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const modelRuntime = await ModelRuntime.create({
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	assert.ok(await modelRuntime.checkAuth("deepseek"), "Configure DeepSeek credentials with pi auth login deepseek.");
	const model = modelRuntime.getModel("deepseek", "deepseek-flash");
	assert.ok(model, "The built-in DeepSeek Flash model must exist.");
	assert.equal(model.baseUrl, "https://api.deepseek.com");
	const configuration = {
		model: { provider: model.provider, id: model.id, api: model.api, baseUrl: model.baseUrl },
		thinkingLevel: "off" as const,
		maxOutputTokensPerRequest: 512,
	};
	const providerPayloadSchema = Type.Object({
		model: Type.Literal("deepseek-flash"),
		thinking: Type.Object({ type: Type.Literal("disabled") }),
	});

	return {
		configuration,
		async createSession(tools: ToolDefinition[]) {
			const settingsManager = SettingsManager.inMemory({
				compaction: { enabled: false },
				retry: { enabled: false, provider: { maxRetries: 0, timeoutMs: defaultReportTaskBudget.timeoutMs } },
				cacheWarming: "off",
				enableAnalytics: false,
				enableInstallTelemetry: false,
			});
			const resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				disabledBuiltinExtensions: ["mcp"],
				additionalExtensionPaths: [resolve(cwd, recorderPath)],
				systemPrompt:
					"Export the requested report. Return only the downloaded report JSON, or failed status with its reason.",
			});
			await resourceLoader.reload();
			assert.deepEqual(resourceLoader.getExtensions().errors, []);
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model,
				thinkingLevel: configuration.thinkingLevel,
				modelRuntime,
				settingsManager,
				resourceLoader,
				sessionManager: SessionManager.create(cwd, join(artifactDir, "sessions")),
				tools: tools.map((tool) => tool.name),
				customTools: tools,
			});
			const requests: ReportSessionRequests = { prepared: 0, responseStatuses: [] };
			const originalPayloadHook = session.agent.onPayload;
			session.agent.onPayload = async (payload, requestModel) => {
				const current = (await originalPayloadHook?.(payload, requestModel)) ?? payload;
				// Wire boundary: enforce the selected model and thinking mode before applying the output cap.
				assert.ok(Check(providerPayloadSchema, current), "Expected DeepSeek Flash with thinking disabled.");
				requests.prepared++;
				console.log(
					`Provider request ${requests.prepared}: max_tokens=${configuration.maxOutputTokensPerRequest}, thinking=disabled`,
				);
				return { ...current, max_tokens: configuration.maxOutputTokensPerRequest };
			};
			const originalResponseHook = session.agent.onResponse;
			session.agent.onResponse = async (response, requestModel) => {
				await originalResponseHook?.(response, requestModel);
				requests.responseStatuses.push(response.status);
				console.log(`Provider response: ${response.status}`);
			};
			session.subscribe((event) => {
				if (event.type === "tool_execution_end") console.log(`${event.toolName}: isError=${event.isError}`);
			});
			return { session, requests };
		},
	};
}
