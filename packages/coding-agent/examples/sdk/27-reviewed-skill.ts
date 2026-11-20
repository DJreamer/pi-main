/** 离线 SDK 示例。运行 node packages/coding-agent/examples/sdk/27-reviewed-skill.ts [已保存的 snapshot/manifest.json]。 */
import { readFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { evolutionFactScopeSchema } from "../../../../.pi/lib/evolution/fact-store.ts";
import { type ReaderContext, renderRecall } from "../../../../.pi/lib/evolution-v2/recall.ts";
import { captureLibrary } from "../../../../.pi/lib/evolution-v2/store.ts";
import { TaskWorkflow } from "../../../../.pi/lib/evolution-v2/task-workflow.ts";
import { recallBudget } from "../../../../.pi/lib/evolution-v2/types.ts";

const reader: ReaderContext = {
	snapshot: null,
	scope: null,
	budget: recallBudget,
	toolNames: [],
	audit: () => {},
	selectBeforeRead: true,
};
if (process.argv[2]) {
	const manifest: unknown = JSON.parse(readFileSync(process.argv[2], "utf8"));
	if (!Check(Type.Object({ scope: evolutionFactScopeSchema }), manifest)) throw new Error("需要带作用域的冻结清单。");
	reader.scope = manifest.scope;
	reader.snapshot = captureLibrary(manifest.scope);
	reader.toolNames = reader.snapshot.items.flatMap(({ record }) =>
		record.body.kind === "skill" ? record.body.toolNames : [],
	);
}
const prompt = "核对当前任务可用的经验。";
const catalog = await renderRecall(reader, prompt);
const faux = fauxProvider({ provider: "reviewed-sdk-example" });
const runtime = await ModelRuntime.create({
	credentials: new InMemoryCredentialStore(),
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
runtime.registerNativeProvider(faux.provider);
await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
faux.setResponses([
	fauxAssistantMessage(
		[
			fauxToolCall("select_skill_versions", {
				ids: catalog.catalogIds.slice(0, 1),
				reason: "演示显式选择或空选。",
			}),
		],
		{ stopReason: "toolUse" },
	),
	fauxAssistantMessage(
		[
			fauxToolCall("check_task_delivery", {
				checks: [
					{
						requirement: "核对",
						status: "unknown",
						finding: "示例没有执行业务工具。",
					},
				],
				matches: [],
				completedWriteIds: [],
			}),
		],
		{ stopReason: "toolUse" },
	),
]);
const task = new TaskWorkflow(
	prompt,
	null,
	(_phase, context) => runtime.completeSimple(faux.getModel(), context),
	(event) => console.log(event),
);
const ids = await task.select(catalog, reader);
// faux 没有 HTTP 层。用明确标注的模拟请求演示宿主核对，真实运行由 provider 的序列化回调确认。
task.verifyPayload({ messages: [{ role: "user", content: task.frame }] });
await task.inspect([]);
task.finish([]);
console.log("离线示例选中的版本", [...ids]);
