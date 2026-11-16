/** Exposes local inspection, reversible memory decisions, exports, and explicit recovery without a model turn. */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type EvolutionFactQueue, type EvolutionFactQueueRequest, inspectEvolutionQueue } from "./fact-queue.ts";
import type { EvolutionFactScope } from "./fact-store.ts";
import { readEvolutionFact } from "./fact-store.ts";
import {
	type EvolutionObservationKind,
	evolutionObservationKey,
	isEvolutionObservationEnabled,
	listEvolutionLibrary,
	rollbackEvolutionPolicy,
	selectEvolutionObservation,
	setEvolutionObservationEnabled,
} from "./memory-policy.ts";
import { readEvolutionMemory } from "./memory-store.ts";

export async function manageEvolution(options: {
	scope: EvolutionFactScope;
	queue: EvolutionFactQueue;
	modelOptions: Omit<EvolutionFactQueueRequest, "source">;
	args: string;
}): Promise<unknown> {
	const [command = "status", ...parts] = options.args.trim().split(/\s+/).filter(Boolean);
	const { scope, queue } = options;
	if (command === "wait") {
		await queue.waitForIdle();
		return { idle: true };
	}
	if (command === "recover") return queue.recover(options.modelOptions);
	if (command === "retry") {
		const [id, ...rest] = parts;
		const ambiguous = rest[0] === "--ambiguous";
		return queue.retry(id ?? "", options.modelOptions, {
			kind: ambiguous ? "ambiguous" : "terminal",
			reason: (ambiguous ? rest.slice(1) : rest).join(" "),
		});
	}
	if (command === "rollback") return rollbackEvolutionPolicy(scope, parts[0] ?? "", parts.slice(1).join(" "));
	if (command === "disable" || command === "enable")
		return setEvolutionObservationEnabled(
			scope,
			parseKind(parts[0]),
			parts[1] ?? "",
			command === "enable",
			parts.slice(2).join(" "),
		);
	if (command === "select" || command === "clear") {
		const kind = parseKind(parts[0]);
		const id = parts[1] ?? "";
		let key: string;
		if (kind === "fact") key = readEvolutionFact(scope, id).fact.key;
		else {
			const record = readEvolutionMemory(scope, id);
			if (record.memory.kind !== kind) throw new Error("Memory kind must match the requested observation.");
			key = record.memory.key;
		}
		return selectEvolutionObservation(scope, kind, key, command === "clear" ? null : id, parts.slice(2).join(" "));
	}
	if (command === "inspect") {
		const kind = parseKind(parts[0]);
		const id = parts[1] ?? "";
		if (kind === "fact") return readEvolutionFact(scope, id);
		const record = readEvolutionMemory(scope, id);
		if (record.memory.kind !== kind) throw new Error("Memory kind must match the requested observation.");
		return record;
	}
	if (command === "export") {
		const record = readEvolutionMemory(scope, parts[0] ?? "");
		if (record.memory.kind !== "skill") throw new Error("Only a learned skill can be exported as SKILL.md.");
		const memory = record.memory;
		const content = [
			"---",
			`name: learned-${record.id.slice(0, 12)}`,
			`description: ${JSON.stringify(memory.whenToUse)}`,
			"---",
			"",
			`# ${memory.title}`,
			"",
			"历史候选技能，效果未评测；仅在适用条件相同且当前事实依赖有效时参考。",
			"",
			`适用条件：${memory.whenToUse}`,
			"",
			...memory.steps.map((step, index) => `${index + 1}. ${step}`),
			"",
			"完成检查：",
			...memory.checks.map((check) => `- ${check}`),
			"",
			"不适用条件：",
			...memory.avoidWhen.map((condition) => `- ${condition}`),
			"",
			`需要工具：${memory.toolNames.join("、")}`,
			`事实依赖：${memory.factKeys.join("、") || "无"}`,
			`来源会话：${record.source.sessionId}`,
			`来源摘要：${record.source.sourceSummaryEntryId}`,
			`观察 ID：${record.id}`,
			"",
			"原始引用数据：",
			"```json",
			JSON.stringify(memory.evidence, null, 2),
			"```",
			"",
		].join("\n");
		const directory = join(scope.projectRoot, ".pi", "evolution", "exports", record.id);
		mkdirSync(directory, { recursive: true });
		const path = join(directory, "SKILL.md");
		try {
			writeFileSync(path, content, { encoding: "utf8", flag: "wx" });
		} catch (error) {
			if (
				!(
					error instanceof Error &&
					"code" in error &&
					error.code === "EEXIST" &&
					readFileSync(path, "utf8") === content
				)
			)
				throw error;
		}
		return { path, installed: false, status: "candidate", effectiveness: "unmeasured" };
	}
	const library = listEvolutionLibrary(scope);
	if (command === "list") {
		const kind = parts[0] === undefined ? null : parseKind(parts[0]);
		return {
			items: library.items
				.filter((item) => kind === null || item.kind === kind)
				.map((item) => ({
					kind: item.kind,
					id: item.record.id,
					key: evolutionObservationKey(item),
					enabled: isEvolutionObservationEnabled(scope, item),
					status: item.record.status,
					effectiveness: item.record.effectiveness,
				})),
			issues: library.issues,
		};
	}
	if (command !== "status")
		throw new Error(
			"Commands: status, list, inspect, disable, enable, select, clear, rollback, recover, retry, wait, export; project controls: init, on, off.",
		);
	const inspected = inspectEvolutionQueue(scope);
	return {
		scope,
		observations: library.items.length,
		enabled: library.items.filter((item) => isEvolutionObservationEnabled(scope, item)).length,
		jobs: inspected.jobs.map(({ job }) => ({ id: job.id, retryOf: job.retryOf ?? null, state: job.state })),
		issues: [...library.issues, ...inspected.issues],
	};
}

function parseKind(value: string | undefined): EvolutionObservationKind {
	// Command-input boundary: kinds determine which scoped store can be addressed.
	if (value === "fact" || value === "skill" || value === "preference") return value;
	throw new Error("Expected memory kind: fact, skill, or preference.");
}
