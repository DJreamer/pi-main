/** Injects one per-run candidate snapshot at request time and records selection as non-model session metadata. */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { EvolutionFactQueueFailure } from "./fact-queue.ts";
import { evolutionFactContextType, evolutionFactRetrievalBudget, retrieveEvolutionFacts } from "./fact-retriever.ts";
import { type EvolutionFactScope, normalizeEvolutionFactScope } from "./fact-store.ts";
import { evolutionMemoryContextType, retrieveEvolutionMemories } from "./memory-retriever.ts";

interface FactContextMessage {
	role: "custom";
	customType: string;
	content: string;
	display: false;
	timestamp: number;
}

type ContextState =
	| { kind: "idle" }
	| { kind: "pending"; query: string; sessionId: string }
	| { kind: "ready"; sessionId: string; cwd: string; scopeRoot: string; messages: FactContextMessage[] };

/** Attaches bounded recall to user-started runs; failures leave the main conversation usable. */
export function createEvolutionFactContext(options: {
	scope: EvolutionFactScope;
	onError: (failure: EvolutionFactQueueFailure) => void;
}): ExtensionFactory {
	return createEvolutionContext(() => options.scope, options.onError);
}

/** Resolves the current scope once per user run and injects all learned memory kinds with fixed per-run budgets. */
export function createEvolutionContext(
	resolveScope: (ctx: ExtensionContext) => EvolutionFactScope | null,
	onError: (failure: EvolutionFactQueueFailure) => void,
): ExtensionFactory {
	return (pi) => {
		let state: ContextState = { kind: "idle" };
		const reset = pi.events.on("evolution:reset-context", (data) => {
			// Event-bus boundary: reset only the cached reference belonging to this project.
			if (
				Check(Type.Object({ projectRoot: Type.String() }), data) &&
				state.kind === "ready" &&
				state.scopeRoot === data.projectRoot
			)
				state = { kind: "idle" };
		});
		pi.on("before_agent_start", (event, ctx) => {
			state =
				event.messageType === "user"
					? { kind: "pending", query: event.prompt, sessionId: ctx.sessionManager.getSessionId() }
					: { kind: "idle" };
		});
		pi.on("context", (event, ctx) => {
			const messages = event.messages.filter(
				(message) =>
					message.role !== "custom" ||
					(message.customType !== evolutionFactContextType && message.customType !== evolutionMemoryContextType),
			);
			if (state.kind === "pending") {
				const pending = state;
				state = { kind: "idle" };
				try {
					if (pending.sessionId !== ctx.sessionManager.getSessionId()) return { messages };
					const selectedScope = resolveScope(ctx);
					if (selectedScope === null) return { messages };
					const scope = normalizeEvolutionFactScope(selectedScope);
					const cwd = relative(scope.projectRoot, realpathSync.native(ctx.cwd));
					if (isAbsolute(cwd) || cwd === ".." || cwd.startsWith(`..${sep}`)) {
						throw new Error(
							"Fact recall requires the current working directory to belong to the scoped project.",
						);
					}
					const retrieval = retrieveEvolutionFacts({
						scope,
						query: pending.query,
						toolNames: pi.getActiveTools(),
					});
					const timestamp = Date.now();
					const learned = retrieveEvolutionMemories({
						scope,
						query: pending.query,
						toolNames: pi.getActiveTools(),
						availableFactKeys: retrieval.selected.map((hit) => hit.record.fact.key),
					});
					pi.appendEntry("evolution-fact-retrieval", {
						version: 1,
						id: randomUUID(),
						createdAt: new Date(timestamp).toISOString(),
						budget: evolutionFactRetrievalBudget,
						...retrieval,
						learned,
					});
					state = {
						kind: "ready",
						sessionId: pending.sessionId,
						cwd: ctx.cwd,
						scopeRoot: scope.projectRoot,
						messages: [
							[evolutionFactContextType, retrieval.content],
							[evolutionMemoryContextType, learned.content],
						]
							.filter(([, content]) => content.length > 0)
							.map(
								([customType, content]): FactContextMessage => ({
									role: "custom",
									customType,
									content,
									display: false,
									timestamp,
								}),
							),
					};
					const unavailable = retrieval.issues.filter(
						(issue) => issue.kind === "unavailable" || issue.kind === "knowledge-unavailable",
					);
					if (unavailable.length > 0)
						onError({
							jobFile: null,
							reason: `${unavailable.length} fact observation(s) or knowledge version(s) were unavailable and skipped; see the retrieval metadata.`,
						});
				} catch (error) {
					state = { kind: "idle" };
					onError({ jobFile: null, reason: error instanceof Error ? error.message : String(error) });
				}
			}
			if (state.kind !== "ready") return { messages };
			if (state.sessionId !== ctx.sessionManager.getSessionId() || state.cwd !== ctx.cwd) {
				state = { kind: "idle" };
				return { messages };
			}
			if (state.messages.length === 0) return { messages };
			// Keep the current user request after the reference while leaving the earlier transcript prefix stable.
			const lastUser = messages.findLastIndex((message) => message.role === "user");
			const index = lastUser < 0 ? 0 : lastUser;
			return { messages: [...messages.slice(0, index), ...state.messages, ...messages.slice(index)] };
		});
		pi.on("agent_settled", () => {
			state = { kind: "idle" };
		});
		pi.on("session_start", () => {
			state = { kind: "idle" };
		});
		pi.on("session_shutdown", () => {
			reset();
			state = { kind: "idle" };
		});
	};
}
