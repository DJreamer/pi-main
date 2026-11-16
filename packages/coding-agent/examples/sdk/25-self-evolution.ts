/**
 * 完整离线自进化演示：三类记忆、值冲突更正、跨会话回注、停用回滚和技能导出。
 * 仓库根目录运行：node packages/coding-agent/examples/sdk/25-self-evolution.ts
 * 三个 faux 模型仅提供固定脚本响应；工具经过真实 Pi 执行管线，不访问真实模型 API。
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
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
import {
	type EvolutionFactReobserver,
	readEvolutionFactCorrection,
} from "../../../../.pi/lib/evolution/fact-correction.ts";
import { inspectEvolutionQueue } from "../../../../.pi/lib/evolution/fact-queue.ts";
import {
	type EvolutionFact,
	evolutionFactScopeSchema,
	listEvolutionFacts,
} from "../../../../.pi/lib/evolution/fact-store.ts";
import {
	listEvolutionLibrary,
	rollbackEvolutionPolicy,
	setEvolutionObservationEnabled,
} from "../../../../.pi/lib/evolution/memory-policy.ts";
import { retrieveEvolutionMemories } from "../../../../.pi/lib/evolution/memory-retriever.ts";
import { evolutionMemorySchema } from "../../../../.pi/lib/evolution/memory-store.ts";
import { initializeEvolutionProject, writeEvolutionProject } from "../../../../.pi/lib/evolution/project-config.ts";
import { createEvolutionProjectExtension } from "../../../../.pi/lib/evolution/project-extension.ts";

const artifacts = resolve(".artifacts/evolution/self-evolution", randomUUID());
const projectRoot = join(artifacts, "project");
const agentDir = join(artifacts, "agent");
mkdirSync(projectRoot, { recursive: true });
mkdirSync(agentDir, { recursive: true });
const main = fauxProvider({ provider: "evolution-demo-main" });
const learner = fauxProvider({ provider: "evolution-demo-learner" });
const probe = fauxProvider({ provider: "evolution-demo-probe" });
const runtime = await ModelRuntime.create({
	credentials: new InMemoryCredentialStore(),
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
for (const model of [main, learner, probe]) runtime.registerNativeProvider(model.provider);
await runtime.refresh({ providers: [main.provider.id, learner.provider.id, probe.provider.id], allowNetwork: false });
const project = initializeEvolutionProject(projectRoot);
writeEvolutionProject(project, {
	...project.config,
	environment: "offline-export-demo",
	learningModel: { provider: learner.provider.id, id: learner.getModel().id },
});
const settings = SettingsManager.inMemory({
	retry: { enabled: false },
	compaction: { enabled: false },
	cacheWarming: "off",
	enableAnalytics: false,
	enableInstallTelemetry: false,
});
let limit = 200;
let actualBatchSize: number | undefined;
let usedFactId: string | undefined;
let usedVersionId: string | undefined;
const sessions: Awaited<ReturnType<typeof createAgentSession>>["session"][] = [];
const tools = [
	defineTool({
		name: "get_export_limits",
		label: "读取限制",
		description: "Read the current export limits.",
		parameters: Type.Object({}),
		execute: async () => ({
			content: [{ type: "text", text: JSON.stringify({ maxBatchSize: limit }) }],
			details: {},
		}),
	}),
	defineTool({
		name: "start_export",
		label: "创建导出",
		description: "Create an export using its current batch limit.",
		parameters: Type.Object({ batchSize: Type.Integer({ minimum: 1 }) }),
		execute: async (_id, params) => {
			if (params.batchSize > limit) throw new Error(`Current maximum is ${limit}.`);
			actualBatchSize = params.batchSize;
			return {
				content: [{ type: "text", text: JSON.stringify({ status: "created", batchSize: params.batchSize }) }],
				details: {},
			};
		},
	}),
];

// 查询会话只装记录器和只读工具，不装学习扩展，防止递归学习。
const probeManager = SessionManager.create(projectRoot, join(artifacts, "probe-sessions"));
const probeResources = new DefaultResourceLoader({
	cwd: projectRoot,
	agentDir,
	settingsManager: settings,
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	noContextFiles: true,
	disabledBuiltinExtensions: ["mcp"],
	extensionFactories: [evolutionRunTrace],
	systemPrompt: "Execute the single declared read-only query.",
});
await probeResources.reload();
const { session: probeSession } = await createAgentSession({
	cwd: projectRoot,
	agentDir,
	modelRuntime: runtime,
	model: probe.getModel(),
	settingsManager: settings,
	resourceLoader: probeResources,
	sessionManager: probeManager,
	tools: ["get_export_limits"],
	customTools: [tools[0]],
});
sessions.push(probeSession);
const observer: EvolutionFactReobserver = {
	id: "default-export-limit/v1",
	key: "start_export.batchSize.maximum",
	toolName: "get_export_limits",
	accepts: (fact) =>
		fact.key === "start_export.batchSize.maximum" &&
		fact.statement === `当前服务的批量上限为 ${fact.value}。` &&
		fact.beforeAction === `为当前服务创建导出前设置 batchSize=${fact.value}。`,
	observe: async ({ toolCallId, signal }) => {
		signal.throwIfAborted();
		const beforeRunEntryId = probeManager.getLeafId();
		probe.setResponses([
			fauxAssistantMessage([fauxToolCall("get_export_limits", {}, { id: toolCallId })], { stopReason: "toolUse" }),
			fauxAssistantMessage("只读查询完成。"),
		]);
		const abort = () => {
			void probeSession.abort();
		};
		signal.addEventListener("abort", abort, { once: true });
		try {
			await probeSession.prompt("Read the current export limit exactly once.");
			signal.throwIfAborted();
		} finally {
			signal.removeEventListener("abort", abort);
		}
		const summary = probeManager
			.getEntries()
			.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-run");
		const sessionFile = probeManager.getSessionFile();
		assert.ok(summary && sessionFile);
		return {
			source: {
				sessionId: probeManager.getSessionId(),
				sessionFile,
				beforeRunEntryId,
				sourceSummaryEntryId: summary.id,
			},
			fact: observedFact(probeManager),
		};
	},
};

async function mainSession() {
	const manager = SessionManager.create(projectRoot, join(artifacts, "main-sessions"));
	const loader = new DefaultResourceLoader({
		cwd: projectRoot,
		agentDir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		disabledBuiltinExtensions: ["mcp"],
		extensionFactories: [evolutionRunTrace, createEvolutionProjectExtension({ reobservers: [observer] })],
		systemPrompt: "Complete the current export and README task using the declared tools.",
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const { session } = await createAgentSession({
		cwd: projectRoot,
		agentDir,
		modelRuntime: runtime,
		model: main.getModel(),
		settingsManager: settings,
		resourceLoader: loader,
		sessionManager: manager,
		tools: tools.map((tool) => tool.name),
		customTools: tools,
	});
	await session.bindExtensions({ uiContext: undefined });
	sessions.push(session);
	return { session, manager };
}

function observedFact(manager: SessionManager): EvolutionFact {
	const result = manager
		.getEntries()
		.findLast(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.toolName === "get_export_limits",
		);
	assert.ok(result?.type === "message" && result.message.role === "toolResult");
	const decoded: unknown = JSON.parse(
		result.message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n"),
	);
	assert.ok(Check(Type.Object({ maxBatchSize: Type.Integer({ minimum: 1 }) }), decoded));
	const value = decoded.maxBatchSize;
	return {
		key: "start_export.batchSize.maximum",
		value,
		statement: `当前服务的批量上限为 ${value}。`,
		beforeAction: `为当前服务创建导出前设置 batchSize=${value}。`,
		evidence: [
			{
				entryId: result.id,
				toolCallId: result.message.toolCallId,
				toolName: result.message.toolName,
				quote: `"maxBatchSize":${value}`,
			},
		],
	};
}

function reference(context: TranscriptContext, tag: string): unknown {
	const text = context.messages
		.filter((message) => message.role === "user")
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: message.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("\n"),
		)
		.find((text) => text.startsWith(`<${tag}>`));
	assert.ok(text, `Expected ${tag} in the actual provider request.`);
	return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}

try {
	const first = await mainSession();
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("get_export_limits", {}, { id: "first-limit" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("start_export", { batchSize: 200 }, { id: "first-export" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("首轮导出完成。"),
	]);
	learner.setResponses([
		() => {
			const fact = observedFact(first.manager);
			const user = first.manager
				.getEntries()
				.findLast((entry) => entry.type === "message" && entry.message.role === "user");
			assert.ok(user);
			return fauxAssistantMessage(
				JSON.stringify({
					status: "memories",
					facts: [fact],
					memories: [
						{
							kind: "skill",
							key: "export.workflow",
							title: "Export workflow",
							whenToUse: "create export using current batch size",
							steps: [
								"读取当前批量限制，并从当前事实取得参数。",
								"调用 start_export，检查返回 status=created。",
							],
							checks: ["导出已创建且批量参数符合当前限制。"],
							avoidWhen: ["服务或接口版本不同。"],
							toolNames: ["get_export_limits", "start_export"],
							factKeys: [fact.key],
							evidence: fact.evidence,
						},
						{
							kind: "preference",
							key: "readme.language",
							instruction: "README 使用中文。",
							appliesTo: "README documentation",
							evidence: [{ entryId: user.id, quote: "以后 README 使用中文。" }],
						},
					],
				}),
			);
		},
		() => {
			const fact = observedFact(first.manager);
			limit = 125;
			return fauxAssistantMessage(JSON.stringify({ status: "facts", facts: [fact] }));
		},
		fauxAssistantMessage('{"status":"none","reason":"本轮复用了已存候选，没有新的限制或用户偏好。"}'),
	]);
	await first.session.prompt("以后 README 使用中文。读取限制并完成 export batch size 演示。");
	await first.session.prompt("/evolution wait");
	const audit = first.manager
		.getEntries()
		.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-fact-retrieval");
	assert.ok(audit?.type === "custom" && Check(Type.Object({ scope: evolutionFactScopeSchema }), audit.data));
	const scope = audit.data.scope;
	assert.equal(listEvolutionLibrary(scope).items.length, 3);
	console.log("1. 已自动保存事实、技能和显式用户偏好。");
	limit = 100;
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("get_export_limits", {}, { id: "changed-limit" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("服务现在报告 100。"),
	]);
	await first.session.prompt("Read the changed export batch size limit.");
	await first.session.prompt("/evolution wait");
	const correction = readEvolutionFactCorrection(scope, "start_export.batchSize.maximum", listEvolutionFacts(scope));
	assert.ok(correction);
	console.log("2. 200 与 100 产生冲突；独立只读查询实际返回 125，已保存更正关系。");
	await first.session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
	first.session.dispose();
	const next = await mainSession();
	main.setResponses([
		(context) => {
			const facts = reference(context, "evolution-fact-context");
			assert.ok(
				Check(
					Type.Object({
						candidates: Type.Array(
							Type.Object({
								key: Type.String(),
								value: Type.Number(),
								source: Type.Object({ recordId: Type.String(), knowledgeVersionId: Type.String() }),
							}),
						),
					}),
					facts,
				),
			);
			const candidate = facts.candidates.find((item) => item.key === "start_export.batchSize.maximum");
			assert.ok(candidate);
			const memories = reference(context, "evolution-memory-context");
			assert.ok(
				Check(Type.Object({ memories: Type.Array(Type.Object({ memory: evolutionMemorySchema })) }), memories),
			);
			assert.ok(memories.memories.some(({ memory }) => memory.kind === "skill"));
			assert.ok(
				memories.memories.some(({ memory }) => memory.kind === "preference" && memory.instruction.includes("中文")),
			);
			usedFactId = candidate.source.recordId;
			usedVersionId = candidate.source.knowledgeVersionId;
			return fauxAssistantMessage(
				[fauxToolCall("start_export", { batchSize: candidate.value }, { id: "export-from-corrected-memory" })],
				{ stopReason: "toolUse" },
			);
		},
		fauxAssistantMessage("已使用当前候选限制创建导出，并按用户偏好使用中文 README。"),
	]);
	await next.session.prompt("Create export using the current batch size and write README documentation.");
	await next.session.prompt("/evolution wait");
	assert.equal(actualBatchSize, 125);
	assert.equal(usedFactId, correction.representativeId);
	assert.equal(usedVersionId, correction.id);
	console.log("3. 新会话收到三类候选；实际 start_export 参数为 125。");
	const library = listEvolutionLibrary(scope);
	const preference = library.items.find((item) => item.kind === "preference");
	const skill = library.items.find((item) => item.kind === "skill");
	assert.ok(preference && skill);
	const disabled = setEvolutionObservationEnabled(
		scope,
		"preference",
		preference.record.id,
		false,
		"演示人工停用候选偏好。",
	);
	assert.equal(
		retrieveEvolutionMemories({
			scope,
			query: "README documentation",
			toolNames: tools.map((tool) => tool.name),
			availableFactKeys: ["start_export.batchSize.maximum"],
		}).selected.filter((hit) => hit.record.memory.kind === "preference").length,
		0,
	);
	rollbackEvolutionPolicy(scope, disabled.id, "演示恢复上一个偏好状态。");
	await next.session.prompt(`/evolution export ${skill.record.id}`);
	const exported = join(projectRoot, ".pi", "evolution", "exports", skill.record.id, "SKILL.md");
	const exportAudit = next.manager
		.getEntries()
		.findLast((entry) => entry.type === "custom" && entry.customType === "evolution-admin");
	assert.ok(existsSync(exported), `技能导出失败：${JSON.stringify(exportAudit)}`);
	const jobs = inspectEvolutionQueue(scope);
	assert.equal(jobs.jobs.length, 3);
	assert.ok(jobs.jobs.every(({ job }) => job.state.status === "finished"));
	assert.equal(learner.state.callCount, 3);
	const errors = [
		...jobs.issues.map((issue) => issue.reason),
		...jobs.jobs.flatMap(({ job }) =>
			job.state.status === "finished" &&
			(job.state.extractionStatus === "error" || job.state.extractionStatus === "rejected")
				? [job.state.resultFile]
				: [],
		),
	];
	assert.deepEqual(errors, []);
	const result = {
		scope,
		observations: library.items.length,
		actualBatchSize,
		usedFactId,
		correctionVersionId: correction.id,
		policyEventId: disabled.id,
		exportedSkill: exported,
		sourceSessions: [first.manager.getSessionFile(), probeManager.getSessionFile(), next.manager.getSessionFile()],
		learningRequests: learner.state.callCount,
		effectiveness: "unmeasured",
		errors,
	};
	writeFileSync(join(artifacts, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
	console.log("4. 偏好停用、回滚和技能导出验证通过。");
	console.log("结果目录：", artifacts);
	console.log("功能链路验证完成；尚未进行真实模型效果评测。");
} finally {
	for (const session of sessions) {
		await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
}
