/** Connects V2 to normal Pi without registering the deprecated V1 runtime. */

import { realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createEmbeddingRuntime } from "./embedding-client.ts";
import { inspectEmbeddingBilling, retryEmbeddingAttempt } from "./embedding-journal.ts";
import { defaultHybridSettings } from "./embedding-types.ts";
import { initializeV2Project, readV2Project, resolveV2Scope, writeV2Project } from "./project.ts";
import { inspectV2Queue } from "./queue.ts";
import { readSchemas } from "./recall.ts";
import { createEvolutionV2Session } from "./session.ts";
import { captureLibrary, readExperience, rollbackExperience, scopeDirectory, selectExperience } from "./store.ts";
import { experienceRetirement } from "./types.ts";
import { prepareVectorIndex, readVectorIndex } from "./vector-index.ts";

/** Makes V2 the sole project runtime while retaining explicit historical SDK and evaluation entry points. */
export function createV2ProjectExtension(): ExtensionFactory {
	return (pi) => {
		const engine = createEvolutionV2Session({
			onError: (failure) => {
				pi.appendEntry("evolution-v2-error", failure);
			},
			resolve: (ctx, taskTools) => {
				const project = readV2Project(ctx.cwd);
				if (!project) return null;
				const retrieval = project.config.retrieval;
				if (retrieval?.mode === "hybrid" && (project.config.learningEnabled || project.config.recallEnabled)) {
					if (retrieval.pricing.usdPerCny === null || !retrieval.pricing.conversionBasis.trim())
						throw new Error("先用 /evolution retrieval hybrid USD_PER_CNY 换算依据 配置预算，再开启新会话。");
					if (!process.env[retrieval.profile.apiKeyEnv])
						throw new Error(`V2 混合检索缺少本机环境变量 ${retrieval.profile.apiKeyEnv}；配置后重启 Pi。`);
				}
				const scope = resolveV2Scope(project, taskTools);
				const common = {
					workflow: project.config.workflow,
					scope,
					recallEnabled: project.config.recallEnabled,
					budget: project.config.recallBudget,
					retirement: project.config.retirement ?? experienceRetirement,
					retrieval: project.config.retrieval ?? { mode: "keyword" as const },
				};
				if (!project.config.learningEnabled) return { ...common, mode: "read" };
				const model =
					project.config.learningModel === "current"
						? ctx.model
						: ctx.modelRegistry.find(project.config.learningModel.provider, project.config.learningModel.id);
				if (!model) throw new Error("V2 learning model is unavailable; freeze learning to use recall only.");
				return {
					...common,
					mode: "learn",
					learning: {
						scope,
						model,
						toolNames: [...taskTools.map((tool) => tool.name), ...Object.keys(readSchemas)],
						modelRuntime: {
							completeSimple: (requestModel, context, options) =>
								ctx.modelRegistry.streamSimple(requestModel, context, options).result(),
						},
					},
				};
			},
		});
		engine.extension(pi);
		pi.registerCommand("evolution", {
			description: "管理 V2 自进化；init 创建并启用独立库，freeze 只关闭写入；V1 已废弃。",
			handler: async (args, ctx) => {
				try {
					const [command = "status", ...parts] = args.trim().split(/\s+/).filter(Boolean);
					let project = readV2Project(ctx.cwd);
					if (command === "init" || command === "init-v2") {
						await engine.close();
						project = initializeV2Project(ctx.cwd);
						pi.events.emit("evolution-v2:reset", {});
						pi.appendEntry("evolution-v2-admin", { command, project });
						ctx.ui.notify("已启用 V2 独立空库；V1 数据保留。新会话开始使用。", "info");
						return;
					}
					if (!project) {
						throw new Error("当前项目未启用 V2。请执行 /evolution init；V1 已废弃，不会自动启动或迁移旧记忆。");
					}
					const scope = resolveV2Scope(
						project,
						pi.getAllTools().filter((tool) => !Object.hasOwn(readSchemas, tool.name)),
					);
					let result: unknown;
					if (
						command === "freeze" ||
						command === "learning" ||
						command === "recall" ||
						command === "on" ||
						command === "off"
					) {
						if ((command === "learning" || command === "recall") && !["on", "off"].includes(parts[0]))
							throw new Error("Use learning on|off or recall on|off.");
						await engine.close();
						const config = {
							...project.config,
							learningEnabled:
								command === "freeze"
									? false
									: command === "learning"
										? parts[0] === "on"
										: command === "on"
											? true
											: command === "off"
												? false
												: project.config.learningEnabled,
							recallEnabled:
								command === "recall"
									? parts[0] === "on"
									: command === "on"
										? true
										: command === "off"
											? false
											: project.config.recallEnabled,
						};
						writeV2Project(project, config);
						pi.events.emit("evolution-v2:reset", {});
						result = { config, queueIdle: true };
					} else if (command === "wait") {
						await engine.waitForIdle();
						result = { idle: true };
					} else if (command === "retrieval") {
						await engine.close();
						const rate = Number(parts[1]);
						if (
							parts[0] !== "keyword" &&
							(parts[0] !== "hybrid" || !Number.isFinite(rate) || rate <= 0 || !parts.slice(2).join(" ").trim())
						)
							throw new Error(
								"Use retrieval keyword, or retrieval hybrid USD_PER_CNY CONVERSION_BASIS. Start a new session afterwards.",
							);
						const config = {
							...project.config,
							retrieval:
								parts[0] === "keyword"
									? { mode: "keyword" as const }
									: defaultHybridSettings(rate, parts.slice(2).join(" ")),
						};
						writeV2Project(project, config);
						pi.events.emit("evolution-v2:reset", {});
						result = { config, nextSessionRequired: true };
					} else if (command === "index") {
						if (!project.config.learningEnabled) throw new Error("Frozen V2 cannot prepare indexes.");
						await engine.waitForIdle();
						const settings = project.config.retrieval;
						if (settings?.mode !== "hybrid") throw new Error("Hybrid retrieval is not configured.");
						const runDir = join(scopeDirectory(scope), "runtime", "admin-index", String(Date.now()));
						const runtime = createEmbeddingRuntime({
							settings,
							runDir,
							journalRoot: join(scopeDirectory(scope), "embedding-jobs"),
						});
						result = await prepareVectorIndex({
							snapshot: captureLibrary(scope),
							settings,
							runtime,
							signal: new AbortController().signal,
						});
					} else if (command === "embedding-retry") {
						if (!project.config.learningEnabled) throw new Error("Frozen V2 cannot authorize embedding retries.");
						const root = realpathSync.native(join(scopeDirectory(scope), "embedding-jobs"));
						const directory = realpathSync.native(resolve(root, parts[0] ?? ""));
						const suffix = relative(root, directory);
						if (!suffix || isAbsolute(suffix) || suffix === ".." || suffix.startsWith(`..${sep}`))
							throw new Error(
								"Embedding retry must name an attempt directory inside this scope's embedding-jobs.",
							);
						const ambiguous = parts[2] === "--ambiguous";
						result = {
							child: retryEmbeddingAttempt(
								directory,
								parts[1] ?? "",
								parts.slice(ambiguous ? 3 : 2).join(" "),
								ambiguous,
							),
							nextSessionRequired: true,
						};
					} else if (command === "recover") {
						if (!project.config.learningEnabled) throw new Error("Frozen V2 learning cannot recover writes.");
						result = engine.recover();
					} else if (command === "retry") {
						if (!project.config.learningEnabled) throw new Error("Frozen V2 learning cannot retry writes.");
						const ambiguous = parts[1] === "--ambiguous";
						result = {
							id: engine.retry(parts[0] ?? "", parts.slice(ambiguous ? 2 : 1).join(" "), ambiguous),
						};
					} else if (command === "inspect") result = readExperience(scope, parts[0] ?? "");
					else if (command === "enable" || command === "disable" || command === "select") {
						await engine.waitForIdle();
						result = selectExperience(scope, parts[0] ?? "", command, parts.slice(1).join(" "));
						pi.events.emit("evolution-v2:reset", {});
					} else if (command === "rollback") {
						await engine.waitForIdle();
						result = rollbackExperience(scope, parts[0] ?? "", parts.slice(1).join(" "));
						pi.events.emit("evolution-v2:reset", {});
					} else if (command === "list" || command === "status") {
						const library = captureLibrary(scope);
						let index: unknown = { status: "keyword" };
						if (project.config.retrieval?.mode === "hybrid") {
							try {
								const selected = readVectorIndex(library, project.config.retrieval);
								index = {
									status: "complete",
									id: selected.id,
									documents: selected.documents.length,
								};
							} catch (error) {
								index = {
									status: "unavailable",
									reason: error instanceof Error ? error.message : String(error),
								};
							}
						}
						result = {
							version: 2,
							readiness:
								project.config.retrieval?.mode === "hybrid"
									? {
											apiKeyEnvironment: project.config.retrieval.profile.apiKeyEnv,
											apiKeyConfigured: Boolean(process.env[project.config.retrieval.profile.apiKeyEnv]),
											conversionConfigured:
												project.config.retrieval.pricing.usdPerCny !== null &&
												Boolean(project.config.retrieval.pricing.conversionBasis.trim()),
										}
									: { mode: "keyword" },
							scope,
							directory: scopeDirectory(scope),
							config: project.config,
							retirement: project.config.retirement ?? experienceRetirement,
							retirements: library.events
								.filter((event) => event.action === "auto_retire")
								.map((event) => ({
									eventId: event.id,
									createdAt: event.createdAt,
									kind: event.kind,
									key: event.key,
									revisionId: event.before?.id ?? null,
									reason: event.reason,
								})),
							head: library.head,
							items: library.items.map(({ record, selection }) => ({
								...selection,
								title: record.body.kind === "skill" ? record.body.title : record.body.key,
								effectiveness: record.effectiveness,
								...(record.body.kind === "skill" ? { decision: record.body.decision } : {}),
							})),
							issues: library.issues,
							queue: inspectV2Queue(scope),
							index,
							billing: inspectEmbeddingBilling([
								join(scopeDirectory(scope), "embedding-jobs"),
								join(scopeDirectory(scope), "runtime"),
							]),
						};
					} else
						throw new Error(
							"V2 commands: status, list, inspect ID, wait, freeze, learning on|off, recall on|off, on, off, enable|disable|select ID REASON, rollback EVENT REASON, recover, retry ID [--ambiguous] REASON, retrieval keyword|hybrid USD_PER_CNY BASIS, index, embedding-retry RELATIVE_DIRECTORY ATTEMPT_ID [--ambiguous] REASON.",
						);
					pi.appendEntry("evolution-v2-admin", { command: args, result });
					ctx.ui.notify(JSON.stringify(result, null, 2), "info");
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					pi.appendEntry("evolution-v2-admin", {
						command: args,
						status: "error",
						reason,
					});
					ctx.ui.notify(reason, "error");
				}
			},
		});
	};
}
