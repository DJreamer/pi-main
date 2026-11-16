/** Connects normal Pi sessions to scoped learning, recall, management, and safe queued-attempt recovery. */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { manageEvolution } from "./admin.ts";
import { createEvolutionContext } from "./fact-context.ts";
import type { EvolutionFactReobserver } from "./fact-correction.ts";
import { isEvolutionLearningRunEligible } from "./fact-learning.ts";
import { EvolutionFactQueue, type EvolutionFactQueueFailure, type EvolutionFactQueueRequest } from "./fact-queue.ts";
import type { EvolutionFactScope } from "./fact-store.ts";
import {
	initializeEvolutionProject,
	readEvolutionProject,
	resolveEvolutionProjectScope,
	writeEvolutionProject,
} from "./project-config.ts";
import { evolutionRunRecordedChannel, evolutionRunRecordedSchema } from "./run-recorded-event.ts";
import { evolutionDigest, publishEvolutionJSON } from "./storage.ts";

interface ProjectBinding {
	scope: EvolutionFactScope;
	queue: EvolutionFactQueue;
	modelOptions: Omit<EvolutionFactQueueRequest, "source">;
	recovered: boolean;
}

/** Requires the separate recorder extension, allowing standard project discovery without duplicate run summaries. */
export function createEvolutionProjectExtension(
	options: { reobservers?: readonly EvolutionFactReobserver[] } = {},
): ExtensionFactory {
	return (pi) => {
		const queues = new Map<string, ProjectBinding>();
		let current: ProjectBinding | null = null;
		let lastContext: ExtensionContext | null = null;
		const report = (ctx: ExtensionContext, failure: EvolutionFactQueueFailure) => {
			try {
				const project = readEvolutionProject(ctx.cwd);
				if (project)
					publishEvolutionJSON(join(project.projectRoot, ".pi", "evolution", "errors", `${randomUUID()}.json`), {
						createdAt: new Date().toISOString(),
						...failure,
					});
			} catch {
				/* Reporting cannot turn a completed main task into a failed task. */
			}
			ctx.ui.notify(`自进化：${failure.reason}`, "warning");
		};
		const bind = (
			ctx: ExtensionContext,
			mode: "run" | "manage" = "run",
		): { scope: EvolutionFactScope; binding: ProjectBinding | null } | null => {
			const project = readEvolutionProject(ctx.cwd);
			if (!project || (!project.config.enabled && mode === "run")) return null;
			const scope = resolveEvolutionProjectScope(project, pi.getAllTools());
			const model: Model<Api> | undefined =
				project.config.learningModel === "current"
					? ctx.model
					: ctx.modelRegistry.find(project.config.learningModel.provider, project.config.learningModel.id);
			if (!model) {
				report(ctx, { jobFile: null, reason: "没有可用的学习模型；仍可读取本地候选记忆。" });
				return { scope, binding: null };
			}
			const key = evolutionDigest([scope, model.provider, model.id, model.api, model.baseUrl]);
			let binding = queues.get(key);
			if (!binding) {
				const modelOptions: ProjectBinding["modelOptions"] = {
					scope,
					model,
					modelRuntime: {
						completeSimple: (requestModel, context, options) =>
							ctx.modelRegistry.streamSimple(requestModel, context, options).result(),
					},
				};
				const queue = new EvolutionFactQueue((failure) => report(ctx, failure), options.reobservers);
				binding = { scope, queue, modelOptions, recovered: false };
				queues.set(key, binding);
			}
			if (project.config.enabled && !binding.recovered) {
				const recovery = binding.queue.recover(binding.modelOptions);
				binding.recovered = true;
				for (const issue of recovery.skipped) report(ctx, { jobFile: issue.id, reason: issue.reason });
			}
			return { scope, binding };
		};
		createEvolutionContext(
			(ctx) => {
				lastContext = ctx;
				const resolved = bind(ctx);
				current = resolved?.binding ?? null;
				return resolved?.scope ?? null;
			},
			(failure) => {
				if (lastContext) report(lastContext, failure);
			},
		)(pi);
		pi.on("before_agent_start", () => {
			current = null;
		});
		pi.on("session_start", (_event, ctx) => {
			try {
				bind(ctx);
			} catch (error) {
				report(ctx, { jobFile: null, reason: error instanceof Error ? error.message : String(error) });
			}
		});
		const unsubscribe = pi.events.on(evolutionRunRecordedChannel, (data) => {
			if (!current) return;
			try {
				// Event-bus boundary: background learning accepts only native recorded-run envelopes.
				if (!Check(evolutionRunRecordedSchema, data)) throw new Error("Invalid evolution run notification.");
				if (data.source.sessionId !== lastContext?.sessionManager.getSessionId()) return;
				if (!data.aborted && isEvolutionLearningRunEligible(current.scope, data.source, data.toolCallCount))
					current.queue.enqueue({ ...current.modelOptions, source: data.source });
			} catch (error) {
				if (lastContext)
					report(lastContext, { jobFile: null, reason: error instanceof Error ? error.message : String(error) });
			}
		});
		pi.registerCommand("evolution", {
			description: "查看、停用、选择、回滚记忆，或恢复与显式重试学习任务",
			handler: async (args, ctx) => {
				try {
					const command = args.trim() || "status";
					let result: unknown;
					if (command === "init") result = initializeEvolutionProject(ctx.cwd);
					else if (command === "on" || command === "off") {
						const project = readEvolutionProject(ctx.cwd) ?? initializeEvolutionProject(ctx.cwd);
						if (command === "off") {
							pi.events.emit("evolution:reset-context", { projectRoot: project.projectRoot });
							for (const item of queues.values()) await item.queue.close();
							queues.clear();
							current = null;
						}
						writeEvolutionProject(project, { ...project.config, enabled: command === "on" });
						result = { enabled: command === "on" };
					} else {
						if (!readEvolutionProject(ctx.cwd)?.config.enabled && /^(recover|retry)\b/.test(command))
							throw new Error("请先用 /evolution on 开启学习，再恢复或重试任务。");
						const binding = bind(ctx, "manage")?.binding;
						if (!binding)
							result = { enabled: false, message: "请使用 /evolution init 或 on，并配置可用的学习模型。" };
						else result = await manageEvolution({ ...binding, args: command });
					}
					pi.appendEntry("evolution-admin", { command, result });
					ctx.ui.notify(JSON.stringify(result, null, 2), "info");
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					pi.appendEntry("evolution-admin", { command: args, status: "error", reason });
					ctx.ui.notify(reason, "error");
				}
			},
		});
		pi.on("session_shutdown", async () => {
			unsubscribe();
			for (const item of queues.values()) await item.queue.close();
			queues.clear();
			current = null;
		});
	};
}
