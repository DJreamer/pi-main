/**
 * 演示：正常任务结束后自动学习，再由下一轮任务检索并使用候选事实。
 * 从已构建依赖的源码仓库根目录运行：
 * node packages/coding-agent/examples/sdk/24-auto-facts.ts
 * 两个模型均为本地 faux 脚本模型，不访问真实模型 API，不进行效果评测。
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	defineTool,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import { createEvolutionFactLearning } from "../../../../.pi/lib/evolution/fact-learning.ts";
import { type EvolutionFactQueueFailure, readEvolutionFactJob } from "../../../../.pi/lib/evolution/fact-queue.ts";
import { evolutionFactContextType } from "../../../../.pi/lib/evolution/fact-retriever.ts";
import { listEvolutionFacts } from "../../../../.pi/lib/evolution/fact-store.ts";

const artifactDir = resolve(".artifacts/evolution-run-trace/auto-facts", randomUUID());
const projectRoot = join(artifactDir, "project");
const agentDir = join(artifactDir, "agent");
mkdirSync(projectRoot, { recursive: true });
mkdirSync(agentDir, { recursive: true });
const sourceModel = fauxProvider({ provider: "auto-facts-source" });
const extractionModel = fauxProvider({ provider: "auto-facts-extraction" });
const modelRuntime = await ModelRuntime.create({
	credentials: new InMemoryCredentialStore(),
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
modelRuntime.registerNativeProvider(sourceModel.provider);
modelRuntime.registerNativeProvider(extractionModel.provider);
await modelRuntime.refresh({ providers: [sourceModel.provider.id, extractionModel.provider.id], allowNetwork: false });

const scope = { projectRoot, providerId: "local-tools", serviceId: "export-demo", interfaceVersion: "v1" };
const failures: EvolutionFactQueueFailure[] = [];
let actualBatchSize: number | undefined;
let usedObservationId: string | undefined;
const learning = createEvolutionFactLearning({
	scope,
	modelRuntime,
	model: extractionModel.getModel(),
	onError: (failure) => failures.push(failure),
});
const settingsManager = SettingsManager.inMemory({
	retry: { enabled: false },
	compaction: { enabled: false },
	cacheWarming: "off",
	enableAnalytics: false,
	enableInstallTelemetry: false,
});
const resourceLoader = new DefaultResourceLoader({
	cwd: projectRoot,
	agentDir,
	settingsManager,
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	noContextFiles: true,
	disabledBuiltinExtensions: ["mcp"],
	extensionFactories: [evolutionRunTrace, learning.extension],
	systemPrompt: "Complete the current task using the declared tools and return the observed result.",
});
await resourceLoader.reload();
assert.deepEqual(resourceLoader.getExtensions().errors, []);
const sessionManager = SessionManager.create(projectRoot, join(artifactDir, "sessions"));
const { session } = await createAgentSession({
	cwd: projectRoot,
	agentDir,
	modelRuntime,
	model: sourceModel.getModel(),
	thinkingLevel: "off",
	settingsManager,
	resourceLoader,
	sessionManager,
	tools: ["get_export_limits", "start_export"],
	customTools: [
		defineTool({
			name: "get_export_limits",
			label: "Export limits",
			description: "Read the service limits.",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: '{"maxBatchSize":200}' }], details: {} }),
		}),
		defineTool({
			name: "start_export",
			label: "Start export",
			description: "Create an export using an explicit batch size.",
			parameters: Type.Object({ batchSize: Type.Integer({ minimum: 1 }) }),
			execute: async (_id, params) => {
				if (params.batchSize > 200) throw new Error("The service maximum is 200.");
				actualBatchSize = params.batchSize;
				return {
					content: [{ type: "text", text: JSON.stringify({ status: "created", batchSize: params.batchSize }) }],
					details: {},
				};
			},
		}),
	],
});

sourceModel.setResponses([
	fauxAssistantMessage([fauxToolCall("get_export_limits", {}, { id: "limits-read" })], { stopReason: "toolUse" }),
	fauxAssistantMessage("当前服务的批量上限为 200。"),
]);
extractionModel.setResponses([
	() => {
		// 脚本候选仍引用真实执行并落盘的工具结果，不能预先填写条目 ID。
		const result = sessionManager
			.getEntries()
			.findLast((entry) => entry.type === "message" && entry.message.role === "toolResult");
		assert.ok(result?.type === "message" && result.message.role === "toolResult");
		return fauxAssistantMessage(
			JSON.stringify({
				status: "facts",
				facts: [
					{
						key: "start_export.batchSize.maximum",
						value: 200,
						statement: "当前服务报告的批量上限为 200。",
						beforeAction: "为当前服务创建导出前设置 batchSize=200。",
						evidence: [
							{
								entryId: result.id,
								toolCallId: "limits-read",
								toolName: "get_export_limits",
								quote: '"maxBatchSize":200',
							},
						],
					},
				],
			}),
		);
	},
	fauxAssistantMessage('{"status":"none","reason":"本轮创建成功，没有新的接口约束证据。"}'),
]);

try {
	await session.bindExtensions({});
	await session.prompt("Read the service limits.");
	console.log("正常任务结果：", session.getLastAssistantText());
	await learning.queue.waitForIdle();
	assert.deepEqual(failures, []);
	assert.equal(extractionModel.state.callCount, 1);
	const observations = listEvolutionFacts(scope);
	assert.equal(observations.length, 1);
	assert.equal(observations[0].fact.value, 200);
	assert.equal(observations[0].effectiveness, "unmeasured");
	const memorySchema = Type.Object({
		candidates: Type.Array(
			Type.Object({
				key: Type.String(),
				value: Type.Number(),
				source: Type.Object({ recordId: Type.String() }),
			}),
		),
	});
	sourceModel.setResponses([
		(context) => {
			const reference = context.messages
				.filter((message) => message.role === "user")
				.map((message) =>
					typeof message.content === "string"
						? message.content
						: message.content
								.filter((part) => part.type === "text")
								.map((part) => part.text)
								.join("\n"),
				)
				.find((text) => text.startsWith(`<${evolutionFactContextType}>`));
			assert.ok(reference, "第二轮模型请求必须收到检索到的候选事实。");
			const decoded: unknown = JSON.parse(reference.slice(reference.indexOf("{"), reference.lastIndexOf("}") + 1));
			assert.ok(Check(memorySchema, decoded), "脚本模型只接受本示例的数值约束候选。");
			const candidate = decoded.candidates.find((fact) => fact.key === "start_export.batchSize.maximum");
			assert.ok(candidate);
			usedObservationId = candidate.source.recordId;
			return fauxAssistantMessage(
				[fauxToolCall("start_export", { batchSize: candidate.value }, { id: "export-from-memory" })],
				{ stopReason: "toolUse" },
			);
		},
		fauxAssistantMessage("已按候选批量值创建导出。"),
	]);
	await session.prompt("Create an export using the allowed batchSize.");
	await learning.queue.waitForIdle();
	assert.deepEqual(failures, []);
	assert.equal(actualBatchSize, 200);
	assert.equal(usedObservationId, observations[0].id);
	assert.equal(extractionModel.state.callCount, 2);
	console.log("下一轮任务结果：", session.getLastAssistantText(), "batchSize=", actualBatchSize);
	const queueDir = join(projectRoot, ".pi", "evolution", "queue");
	const jobs = readdirSync(queueDir).filter((file) => file.endsWith(".json"));
	assert.equal(jobs.length, 2);
	const jobFiles = jobs.map((file) => join(queueDir, file));
	const statuses = jobFiles
		.map((file) => {
			const job = readEvolutionFactJob(file);
			assert.ok(job.state.status === "finished");
			return job.state.extractionStatus;
		})
		.sort();
	assert.deepEqual(statuses, ["none", "saved"]);
	console.log("学习任务记录：", jobFiles);
	console.log("候选事实：", JSON.stringify(observations[0], null, 2));
	console.log("演示完成：验证了学习、检索与回注链路；脚本模型使用建议不代表真实模型收益，候选效果尚未评测。");
} finally {
	await learning.queue.close();
	session.dispose();
}
