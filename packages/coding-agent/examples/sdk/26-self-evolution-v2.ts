/**
 * Hermes 式 V2 的离线接线示例：原生工具运行 → 受限复盘 → 独立 skill/memory 库。
 * 从仓库根目录运行：node packages/coding-agent/examples/sdk/26-self-evolution-v2.ts
 * faux 响应是预设脚本，只验证功能链路，不代表真实模型收益。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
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
import evolutionRunTrace from "../../../../.pi/extensions/evolution-run-trace.ts";
import {
	captureLibrary,
	createEmbeddingRuntime,
	createEvolutionV2Session,
	defaultHybridSettings,
	initializeV2Project,
	readVectorIndex,
	resolveV2Scope,
} from "../../../../.pi/lib/evolution-v2/index.ts";

const directory = resolve(".artifacts/evolution/v2", randomUUID());
const projectRoot = join(directory, "project");
const agentDir = join(directory, "agent");
mkdirSync(projectRoot, { recursive: true });
mkdirSync(agentDir, { recursive: true });
const project = initializeV2Project(projectRoot);
const main = fauxProvider({ provider: "v2-example-main" });
const reviewer = fauxProvider({ provider: "v2-example-review" });
const runtime = await ModelRuntime.create({
	credentials: new InMemoryCredentialStore(),
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
for (const model of [main, reviewer]) runtime.registerNativeProvider(model.provider);
await runtime.refresh({ providers: [main.provider.id, reviewer.provider.id], allowNetwork: false });
const tool = defineTool({
	name: "inspect_service",
	label: "读取服务",
	description: "Read the current service's reported page limit.",
	parameters: Type.Object({}),
	execute: async () => ({
		content: [{ type: "text", text: JSON.stringify({ stdout: "page limit: 50\n" }) }],
		details: {},
	}),
});
const scope = resolveV2Scope(project, [tool]);
const retrieval = defaultHybridSettings(0.15, "离线夹具汇率；不代表市场汇率。");
let embeddingRequests = 0;
const embeddingFactory: NonNullable<Parameters<typeof createEvolutionV2Session>[0]["embeddingFactory"]> = (options) =>
	createEmbeddingRuntime({
		...options,
		environment: { DASHSCOPE_API_KEY: "faux-only" },
		fetch: async () => {
			embeddingRequests++;
			return new Response(
				JSON.stringify({
					request_id: `faux-${embeddingRequests}`,
					usage: { input_tokens: 7, image_tokens: 0, total_tokens: 7 },
					output: {
						embeddings: [
							{ index: 0, type: "vl", embedding: Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0)) },
						],
					},
				}),
			);
		},
	});
const engine = createEvolutionV2Session({
	embeddingFactory,
	onError: (failure) => {
		throw new Error(failure.reason);
	},
	resolve: () => ({
		scope,
		mode: "learn",
		recallEnabled: true,
		retrieval,
		runDir: join(directory, "learning"),
		learning: {
			scope,
			model: reviewer.getModel(),
			modelRuntime: runtime,
			toolNames: ["inspect_service"],
		},
	}),
});
const settings = SettingsManager.inMemory({
	retry: { enabled: false },
	compaction: { enabled: false },
	cacheWarming: "off",
	enableAnalytics: false,
	enableInstallTelemetry: false,
});
async function openSession(activeEngine: ReturnType<typeof createEvolutionV2Session>) {
	const manager = SessionManager.create(projectRoot, join(directory, "sessions"));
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
		extensionFactories: [evolutionRunTrace, activeEngine.extension],
		systemPrompt: "Read the requested service limit once.",
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: projectRoot,
		agentDir,
		modelRuntime: runtime,
		model: main.getModel(),
		settingsManager: settings,
		resourceLoader: loader,
		sessionManager: manager,
		tools: ["inspect_service"],
		customTools: [tool],
	});
	await session.bindExtensions({ uiContext: undefined });
	return { session, manager };
}
const { session } = await openSession(engine);
main.setResponses([
	fauxAssistantMessage([fauxToolCall("inspect_service", {})], { stopReason: "toolUse" }),
	fauxAssistantMessage("服务报告每页最多 50 条。"),
]);
reviewer.setResponses([
	fauxAssistantMessage(
		[
			fauxToolCall("evolution_memory_manage", {
				action: "create",
				draft: {
					kind: "memory",
					key: "service.page-limit",
					target: "memory",
					content: "当前服务报告每页最多 50 条；使用前核对当前接口和最新返回。",
					evidenceRefs: ["E2"],
				},
			}),
			fauxToolCall("evolution_skill_manage", {
				action: "create",
				draft: {
					kind: "skill",
					key: "inspect-service-limits",
					title: "读取并核对服务限制",
					whenToUse: "需要确定当前服务的分页限制时。",
					procedure: "调用 inspect_service，读取当前返回的 page limit。",
					pitfalls: "不将旧环境的数值当作当前限制。",
					verification: "返回成功，且明确报告 page limit。",
					toolNames: ["inspect_service"],
					requiredMemoryKeys: [],
					references: [],
					evidenceRefs: ["E2"],
					decision: {
						classification: "new",
						candidates: [],
						reason: "当前作用域为空库。",
						changeSummary: "保存有工具证据的读取流程。",
					},
				},
			}),
		],
		{ stopReason: "toolUse" },
	),
	fauxAssistantMessage("已保存两个候选。"),
]);
try {
	await session.prompt("读取当前服务的分页限制。");
	await engine.waitForIdle();
	const library = captureLibrary(scope);
	assert.deepEqual(library.issues, []);
	assert.equal(library.items.length, 2);
	assert.equal(reviewer.state.callCount, 2);
	const index = readVectorIndex(library, retrieval);
	assert.equal(index.documents.length, 2);
	const frozen = createEvolutionV2Session({
		embeddingFactory,
		onError: (failure) => {
			throw new Error(failure.reason);
		},
		resolve: () => ({ scope, mode: "read", recallEnabled: true, retrieval, runDir: join(directory, "formal") }),
	});
	const recipient = await openSession(frozen);
	main.setResponses([fauxAssistantMessage("新会话只读候选与完整冻结索引。")]);
	try {
		await recipient.session.prompt("查验当前服务的分页限制。");
		assert.ok(
			recipient.manager
				.getEntries()
				.some((entry) => entry.type === "custom" && entry.customType === "evolution-v2-hybrid-ranking"),
		);
		assert.ok(embeddingRequests >= 3);
	} finally {
		await recipient.session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
		recipient.session.dispose();
	}
	console.log("已验证原生工具、受限复盘、完整分块索引及新会话的实际混合检索。");
	console.log(`原件目录：${directory}`);
	console.log("这是离线接线示例，效果仍未评测。");
} finally {
	await session.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
	session.dispose();
}
