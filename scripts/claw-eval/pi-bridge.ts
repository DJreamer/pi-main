// Runs a real Pi session; Python retains task secrets, service dispatch, and grading.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { AssistantMessage, Context, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	defineTool,
	type InlineExtension,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import evolutionRunTrace from "../../.pi/extensions/evolution-run-trace.ts";
import { createEvolutionFactContext } from "../../.pi/lib/evolution/fact-context.ts";
import { createEvolutionFactLearning } from "../../.pi/lib/evolution/fact-learning.ts";
import { inspectEvolutionQueue } from "../../.pi/lib/evolution/fact-queue.ts";
import { listEvolutionLibrary } from "../../.pi/lib/evolution/memory-policy.ts";
import {
	initializeEvolutionProject,
	resolveEvolutionProjectScope,
	writeEvolutionProject,
} from "../../.pi/lib/evolution/project-config.ts";
import { critiqueTool } from "../../.pi/lib/evolution-v2/decisions.ts";
import type { EmbeddingAttempt, EmbeddingReservation } from "../../.pi/lib/evolution-v2/embedding-types.ts";
import {
	captureLibrary,
	createEmbeddingRuntime,
	createEvolutionV2Session,
	createReaderTools,
	initializeV2Project,
	inspectV2Queue,
	readSchemas,
	readVectorIndex,
	recallBudget,
	resolveV2Scope,
	writeV2Project,
} from "../../.pi/lib/evolution-v2/index.ts";
import type { V2Project } from "../../.pi/lib/evolution-v2/project.ts";
import { createDialogueSource, runDialogue } from "./dialogue.ts";
import { assertBridgeToolNames, bridgeToolNames, budgetReplySchema, startSchema, toolReplySchema } from "./protocol.ts";

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = input[Symbol.asyncIterator]();
let outputClosed = false;
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
	if (error.code === "EPIPE") outputClosed = true;
	else throw error;
});
function send(value: unknown): void {
	if (outputClosed) return;
	process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function reserveRequest(id: string, phase: string, payload: unknown, maxOutputTokens: number): Promise<void> {
	send({
		type: "budget_request",
		id,
		phase,
		inputBytes: Buffer.byteLength(JSON.stringify(payload), "utf8"),
		maxOutputTokens,
	});
	const next = await lines.next();
	assert.ok(!next.done, "Budget controller closed.");
	const reply: unknown = JSON.parse(next.value);
	assert.ok(Check(budgetReplySchema, reply), "Invalid budget reply at the controller boundary.");
	assert.equal(reply.id, id);
	assert.ok(reply.allowed, "Campaign cost reservation rejected; no request was sent.");
}

try {
	const first = await lines.next();
	assert.ok(!first.done, "Missing start envelope.");
	const decoded: unknown = JSON.parse(first.value);
	assert.ok(Check(startSchema, decoded), "Invalid start envelope at the Python process boundary.");
	const options = decoded;
	const isV2 = options.engine === "hermes-v2";
	if (options.workflow)
		assert.ok(isV2 && options.modelId === "deepseek-flash", "Reviewed workflow requires the registered Flash model.");
	const mainController = new AbortController();
	if (options.retrieval) {
		assert.ok(isV2, "Hybrid configuration requires the registered V2 engine.");
		assert.ok(
			options.retrieval.pricing.usdPerCny && options.retrieval.pricing.conversionBasis.trim(),
			"Configure embedding conversion before execution.",
		);
		assert.ok(process.env[options.retrieval.profile.apiKeyEnv], "Embedding credentials are not configured.");
	}
	mkdirSync(options.projectRoot, { recursive: true });
	mkdirSync(options.runDir, { recursive: true });
	const runtime = await ModelRuntime.create({
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const model = runtime.getModel("deepseek", options.modelId);
	assert.ok(model, "Requested DeepSeek model is absent from this Pi baseline.");
	assert.equal(model.baseUrl, "https://api.deepseek.com");
	assert.ok(await runtime.checkAuth("deepseek"), "DeepSeek credentials are not configured.");
	const tools = options.tools.map((tool) =>
		defineTool({
			name: tool.name,
			label: tool.name,
			description: tool.description,
			parameters: Type.Unsafe<Record<string, unknown>>(tool.input_schema),
			executionMode: "sequential",
			execute: async (id, params) => {
				send({ type: "tool_call", id, name: tool.name, arguments: params });
				const next = await lines.next();
				assert.ok(!next.done, "Dispatcher closed before returning a tool result.");
				const reply: unknown = JSON.parse(next.value);
				assert.ok(Check(toolReplySchema, reply), "Invalid tool reply at the dispatcher boundary.");
				assert.equal(reply.id, id);
				// Throwing gives Pi's native error result the same HTTP error status semantics as Claw-Eval.
				if (reply.isError) throw new Error(reply.content.map((part) => part.text).join("\n"));
				return { content: reply.content, details: {} };
			},
		}),
	);
	const project =
		options.mode === "learn" && !isV2
			? initializeEvolutionProject(options.projectRoot)
			: {
					projectRoot: options.projectRoot,
					configFile: join(options.projectRoot, ".pi", "evolution.json"),
					config: {
						version: 1 as const,
						enabled: true,
						environment: options.serviceId,
						learningModel: "current" as const,
					},
				};
	if (options.mode === "learn" && !isV2) {
		project.config = { ...project.config, environment: options.serviceId };
		writeEvolutionProject(project, project.config);
	}
	const v2Project: V2Project =
		isV2 && options.mode === "learn"
			? initializeV2Project(options.projectRoot)
			: {
					projectRoot: options.projectRoot,
					configFile: join(options.projectRoot, ".pi", "evolution.json"),
					config: {
						version: 2,
						workflow: options.workflow,
						learningEnabled: false,
						recallEnabled: true,
						environment: options.serviceId,
						learningModel: { provider: "deepseek", id: options.modelId },
						recallBudget: { ...recallBudget },
					},
				};
	if (isV2 && options.mode === "learn") {
		v2Project.config = {
			...v2Project.config,
			workflow: options.workflow,
			environment: options.serviceId,
			retrieval: options.retrieval ?? { mode: "keyword" },
		};
		writeV2Project(v2Project, v2Project.config);
	}
	const scope = isV2 ? resolveV2Scope(v2Project, tools) : resolveEvolutionProjectScope(project, tools);
	const errors: string[] = [];
	const agentDecisionErrors: string[] = [];
	const recordError = (failure: { reason: string }): void => {
		(failure.reason.startsWith("Agent decision:") ? agentDecisionErrors : errors).push(failure.reason);
	};
	const learningUsage: AssistantMessage[] = [];
	const embeddingUsage: EmbeddingAttempt[] = [];
	let learningRequests = 0;
	let requests = 0;
	let outputTokens = 0;
	let decisionRequests = 0;
	let finalCheckStarted = false;
	const canContinueTask = () =>
		requests + decisionRequests < options.maxTurns &&
		outputTokens < options.maxTotalOutputTokens &&
		!mainController.signal.aborted;
	const learning =
		options.mode === "learn" && !isV2
			? createEvolutionFactLearning({
					scope,
					model,
					modelRuntime: {
						completeSimple: async (
							requestModel,
							context: Context,
							requestOptions?: ModelsSimpleStreamOptions,
						) => {
							const id = `learning-${++learningRequests}`;
							await reserveRequest(id, "learning_and_comparison", context, requestOptions?.maxTokens ?? 2048);
							const response = await runtime.completeSimple(requestModel, context, requestOptions);
							learningUsage.push(response);
							send({
								type: "budget_usage",
								id,
								usage: response.usage,
								complete: response.stopReason !== "error" && response.stopReason !== "aborted",
							});
							return response;
						},
					},
					onError: recordError,
				})
			: undefined;
	const dialogueSource = options.dialogueRounds ? createDialogueSource() : undefined;
	const extensions: InlineExtension[] = [dialogueSource?.extension ?? evolutionRunTrace];
	if (learning) extensions.push(learning.extension);
	const v2 = isV2
		? createEvolutionV2Session({
				onError: recordError,
				canContinueTask,
				taskDecision: async (phase, context) => {
					assert.ok(canContinueTask(), "Model turn budget exceeded.");
					if (phase === "delivery_check") finalCheckStarted = true;
					const id = `task-${phase}-${decisionRequests + 1}`;
					let sent = false;
					const limit = Math.min(options.maxOutputTokens, options.maxTotalOutputTokens - outputTokens);
					const response = await runtime.completeSimple(model, context, {
						maxTokens: limit,
						temperature: 0,
						maxRetries: 0,
						signal: mainController.signal,
						onPayload: async (payload) => {
							assert.ok(Check(Type.Object({ model: Type.Literal(options.modelId) }), payload));
							assertBridgeToolNames(
								payload,
								(context.tools ?? []).map((tool) => tool.name),
							);
							const bounded = {
								...payload,
								max_tokens: limit,
								temperature: 0,
								thinking: { type: "disabled" },
							};
							assert.ok(
								Buffer.byteLength(JSON.stringify(bounded), "utf8") <= options.maxInputBytes,
								"Complete context exceeds the preregistered input limit.",
							);
							await reserveRequest(
								id,
								options.mode === "learn" ? "learning_source_execution" : "evaluation_execution",
								bounded,
								limit,
							);
							decisionRequests++;
							sent = true;
							appendFileSync(
								join(options.runDir, "decision-provider-requests.jsonl"),
								`${JSON.stringify({ id, phase, payload: bounded })}\n`,
							);
							return bounded;
						},
					});
					outputTokens += response.usage.output;
					const complete = response.stopReason !== "error" && response.stopReason !== "aborted";
					// A provider can fail before onPayload; an unsent request has no reservation to settle.
					if (sent) send({ type: "budget_usage", id, usage: response.usage, complete });
					if (!complete) throw new Error(response.errorMessage ?? "Task decision provider failed.");
					return response;
				},
				embeddingFactory: (clientOptions) =>
					createEmbeddingRuntime({
						...clientOptions,
						hooks: {
							reserve: async (reservation: EmbeddingReservation) => {
								send({
									type: "embedding_budget_request",
									id: reservation.attemptId,
									reservation,
								});
								const next = await lines.next();
								assert.ok(!next.done, "Embedding budget controller closed.");
								const reply: unknown = JSON.parse(next.value);
								assert.ok(Check(budgetReplySchema, reply), "Invalid embedding budget reply.");
								assert.equal(reply.id, reservation.attemptId);
								return reply.allowed;
							},
							settle: async (attempt) => {
								embeddingUsage.push(attempt);
								send({
									type: "embedding_budget_usage",
									id: attempt.attemptId,
									attempt,
								});
							},
						},
					}),
				resolve: (_ctx, declared) => {
					const taskDeclarations = declared.filter((tool) =>
						options.tools.some((task) => task.name === tool.name),
					);
					assert.equal(taskDeclarations.length, options.tools.length, "Missing declared V2 task interface.");
					assert.deepEqual(
						resolveV2Scope(v2Project, taskDeclarations),
						scope,
						"V2 tool declaration fingerprint changed.",
					);
					const common = {
						workflow: options.workflow,
						scope,
						budget: v2Project.config.recallBudget,
						recallEnabled: options.mode === "C" || options.mode === "learn",
						retrieval: options.retrieval ?? { mode: "keyword" as const },
						runDir: options.runDir,
						signal: mainController.signal,
					};
					if (options.mode !== "learn") return { ...common, mode: options.mode === "C" ? "read" : "empty" };
					return {
						...common,
						mode: "learn",
						learning: {
							scope,
							model,
							toolNames: [...tools.map((tool) => tool.name), ...Object.keys(readSchemas)],
							modelRuntime: {
								completeSimple: async (requestModel, context, requestOptions) => {
									assert.equal(
										errors.length,
										0,
										"Experience infrastructure failed; no further review request.",
									);
									const role = context.tools?.[0]?.name === critiqueTool ? "critique" : "review";
									const id = `${role}-${++learningRequests}`;
									await reserveRequest(id, "background_review", context, requestOptions?.maxTokens ?? 4096);
									const response = await runtime.completeSimple(requestModel, context, {
										...requestOptions,
										onPayload: async (payload, activeModel) => {
											const current = (await requestOptions?.onPayload?.(payload, activeModel)) ?? payload;
											assert.ok(
												Check(
													Type.Object({
														model: Type.Literal(options.modelId),
													}),
													current,
												),
												"Unexpected V2 review provider payload.",
											);
											const bounded = {
												...current,
												max_tokens: 4096,
												temperature: 0,
												thinking: { type: "disabled" },
											};
											appendFileSync(
												join(options.runDir, "review-provider-requests.jsonl"),
												`${JSON.stringify({ request: learningRequests, role, payload: bounded })}\n`,
											);
											return bounded;
										},
									});
									learningUsage.push(response);
									send({
										type: "budget_usage",
										id,
										usage: response.usage,
										complete: response.stopReason !== "error" && response.stopReason !== "aborted",
									});
									return response;
								},
							},
						},
					};
				},
			})
		: undefined;
	if (v2) extensions.push(v2.extension);
	if (options.mode === "C" && !isV2) extensions.push(createEvolutionFactContext({ scope, onError: recordError }));
	if (options.mode === "B") {
		assert.ok(options.history, "Group B requires the complete visible learning trajectories.");
		const history = options.history;
		extensions.push((pi) => {
			pi.on("context", (event) => {
				const index = event.messages.findLastIndex((message) => message.role === "user");
				return {
					messages: [
						...event.messages.slice(0, index),
						{
							role: "custom",
							customType: "claw-eval-learning-history",
							content: history,
							display: false,
							timestamp: Date.now(),
						},
						...event.messages.slice(index),
					],
				};
			});
		});
	}
	const settings = SettingsManager.inMemory({
		retry: {
			enabled: false,
			provider: { maxRetries: 0, timeoutMs: options.timeoutMs },
		},
		compaction: { enabled: false },
		cacheWarming: "off",
		enableAnalytics: false,
		enableInstallTelemetry: false,
	});
	const agentDir = join(options.runDir, "agent");
	mkdirSync(agentDir, { recursive: true });
	const loader = new DefaultResourceLoader({
		cwd: options.projectRoot,
		agentDir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		disabledBuiltinExtensions: ["mcp"],
		extensionFactories: extensions,
		systemPrompt: options.systemPrompt,
	});
	await loader.reload();
	assert.deepEqual(loader.getExtensions().errors, []);
	const manager = SessionManager.create(options.projectRoot, join(options.runDir, "sessions"));
	const allowedToolNames = bridgeToolNames(options);
	const { session } = await createAgentSession({
		cwd: options.projectRoot,
		agentDir,
		model,
		thinkingLevel: "off",
		modelRuntime: runtime,
		settingsManager: settings,
		resourceLoader: loader,
		sessionManager: manager,
		tools: allowedToolNames,
		customTools: tools,
	});
	await session.bindExtensions({ uiContext: undefined });
	// Check executable registration before before_agent_start can spend on an embedding query.
	session.setActiveToolsByName(allowedToolNames);
	assert.deepEqual(
		session.getActiveToolNames().sort(),
		[...allowedToolNames].sort(),
		"Pi SDK filtered a required evaluation tool before task execution.",
	);
	let mainReservation: string | null = null;
	const responses: AssistantMessage[] = [];
	const originalPayload = session.agent.onPayload;
	session.agent.onPayload = async (payload, requestModel) => {
		assert.equal(errors.length, 0, "Experience infrastructure failed; no further main request.");
		mainController.signal.throwIfAborted();
		const current = (await originalPayload?.(payload, requestModel)) ?? payload;
		assert.ok(Check(Type.Object({ model: Type.Literal(options.modelId) }), current), "Unexpected provider payload.");
		assertBridgeToolNames(current, allowedToolNames);
		v2?.verifyProviderRequest(current);
		// Leave a request and its output allowance for the same final check in each reviewed arm.
		const checkReserved = options.workflow && !finalCheckStarted ? 1 : 0;
		assert.ok(requests + decisionRequests + checkReserved < options.maxTurns, "Model turn budget exceeded.");
		const remaining = options.maxTotalOutputTokens - outputTokens - checkReserved * options.maxOutputTokens;
		assert.ok(remaining > 0, "Total output budget exceeded.");
		const bounded = {
			...current,
			max_tokens: Math.min(options.maxOutputTokens, remaining),
			temperature: 0,
			thinking: { type: "disabled" },
		};
		assert.ok(
			Buffer.byteLength(JSON.stringify(bounded), "utf8") <= options.maxInputBytes,
			"Complete context exceeds the preregistered input limit; no truncation is permitted.",
		);
		requests++;
		await reserveRequest(
			`main-${requests}`,
			options.mode === "learn" ? "learning_source_execution" : "evaluation_execution",
			bounded,
			bounded.max_tokens,
		);
		mainReservation = `main-${requests}`;
		appendFileSync(
			join(options.runDir, "provider-requests.jsonl"),
			`${JSON.stringify({ request: requests, payload: bounded })}\n`,
		);
		return bounded;
	};
	session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "toolResult") {
			send({ type: "native_tool_result", message: event.message });
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			responses.push(event.message);
			outputTokens += event.message.usage.output;
			if (mainReservation !== null) {
				send({
					type: "budget_usage",
					id: mainReservation,
					usage: event.message.usage,
					complete: event.message.stopReason !== "error" && event.message.stopReason !== "aborted",
				});
				mainReservation = null;
			}
			send({ type: "assistant", message: event.message });
		}
	});
	const startedAt = Date.now();
	const timeout = setTimeout(() => {
		mainController.abort(new Error("Main task deadline reached."));
		void session.abort();
	}, options.timeoutMs);
	let runError: string | null = null;
	try {
		if (options.dialogueRounds) {
			assert.ok(isV2 && options.workflow, "Multi-turn evaluation requires reviewed V2.");
			await runDialogue(
				options.prompt,
				options.dialogueRounds,
				async (prompt) => {
					if (requests + decisionRequests + 3 > options.maxTurns) throw new Error("Model turn budget exceeded.");
					if (options.maxTotalOutputTokens - outputTokens <= options.maxOutputTokens + 1)
						throw new Error("Total output budget exceeded.");
					finalCheckStarted = false;
					const previous = responses.length;
					await session.prompt(prompt, { expandPromptTemplates: false });
					assert.ok(responses.length > previous, "Pi did not answer the current public turn.");
					assert.equal(
						errors.length + agentDecisionErrors.length,
						0,
						[...errors, ...agentDecisionErrors].join("\n"),
					);
					return responses[responses.length - 1];
				},
				async (round, answer) => {
					send({ type: "dialogue_turn", round, answer });
					const next = await lines.next();
					assert.ok(!next.done, "Simulation controller closed before dialogue settlement.");
					const reply: unknown = JSON.parse(next.value);
					assert.ok(
						Check(
							Type.Object(
								{
									type: Type.Literal("dialogue_reply"),
									round: Type.Literal(round),
									text: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
								},
								{ additionalProperties: false },
							),
							reply,
						),
					);
					return reply.text;
				},
			);
		} else await session.prompt(options.prompt);
	} catch (error) {
		runError = error instanceof Error ? error.message : String(error);
	} finally {
		clearTimeout(timeout);
	}
	const mainDurationMs = Date.now() - startedAt;
	try {
		dialogueSource?.finish(runError !== null || mainController.signal.aborted);
		if (learning) await learning.queue.waitForIdle();
		if (v2) await v2.waitForIdle();
	} catch (error) {
		recordError({
			reason: error instanceof Error ? error.message : String(error),
		});
	} finally {
		try {
			await session.extensionRunner?.emit({
				type: "session_shutdown",
				reason: "quit",
			});
		} catch (error) {
			recordError({
				reason: error instanceof Error ? error.message : String(error),
			});
		}
		session.dispose();
	}
	let vectorIndex: unknown = null;
	if (options.retrieval && (options.mode === "learn" || options.mode === "C")) {
		try {
			vectorIndex = readVectorIndex(captureLibrary(scope), options.retrieval);
		} catch (error) {
			recordError({
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const result = {
		type: "result",
		mode: options.mode,
		engine: options.engine ?? "v1",
		auxiliaryTools: isV2
			? createReaderTools(() => {
					throw new Error("No live reader.");
				}).map((tool) => ({
					name: tool.name,
					description: tool.description,
					input_schema: tool.parameters,
				}))
			: [],
		scope,
		model: {
			provider: model.provider,
			id: model.id,
			api: model.api,
			baseUrl: model.baseUrl,
			cost: model.cost,
		},
		requests,
		decisionRequests,
		workflow: options.workflow,
		durationMs: mainDurationMs,
		totalDurationMs: Date.now() - startedAt,
		runError,
		errors,
		agentDecisionErrors,
		responses,
		learningUsage,
		embeddingUsage,
		vectorIndex,
		retrieval: options.retrieval ?? { mode: "keyword" },
		recallBudget: isV2 ? v2Project.config.recallBudget : null,
		sessionFile: manager.getSessionFile(),
		entries: manager.getEntries(),
		queue: isV2 && options.mode === "learn" ? inspectV2Queue(scope) : learning ? inspectEvolutionQueue(scope) : null,
		library:
			options.mode === "learn" || options.mode === "C"
				? isV2
					? captureLibrary(scope)
					: listEvolutionLibrary(scope)
				: null,
	};
	writeFileSync(join(options.runDir, "pi-result.json"), `${JSON.stringify(result, null, 2)}\n`);
	send(result);
} catch (error) {
	send({
		type: "fatal",
		reason: error instanceof Error ? error.message : String(error),
	});
	process.exitCode = 1;
} finally {
	input.close();
}
