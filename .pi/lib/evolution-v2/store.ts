/** Stores immutable Markdown revisions and uses a single-child event chain for atomic library changes. */

import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Check } from "typebox/value";
import { type EvolutionFactScope, normalizeEvolutionFactScope } from "../evolution/fact-store.ts";
import { evolutionDigest, publishEvolutionJSON, readEvolutionJSON } from "../evolution/storage.ts";
import { verifyBodyEvidence, verifyEvidence, verifyExperienceSafety } from "./evidence.ts";
import {
	type Experience,
	type ExperienceBody,
	experienceSchema,
	type PolicyEvent,
	policyEventSchema,
	type Selection,
	type StoredEvidence,
} from "./types.ts";

export const emptyHead = "0".repeat(64);
export interface LibraryState {
	scope: EvolutionFactScope;
	head: string;
	selections: Selection[];
	events: PolicyEvent[];
}
export interface LibrarySnapshot extends LibraryState {
	items: { selection: Selection; record: Experience }[];
	issues: { id: string; reason: string }[];
}

/** Resolves only the configured project's V2 scope; it never reads a V1 or another environment's library. */
export function scopeDirectory(scope: EvolutionFactScope): string {
	const normalized = normalizeEvolutionFactScope(scope);
	return join(normalized.projectRoot, ".pi", "evolution-v2", evolutionDigest(normalized));
}

/** Replays complete, content-checked events; publishing a child at its parent's path is the compare-and-swap. */
export function readLibraryState(scope: EvolutionFactScope): LibraryState {
	const normalized = normalizeEvolutionFactScope(scope);
	const result: LibraryState = {
		scope: normalized,
		head: emptyHead,
		selections: [],
		events: [],
	};
	const selected = new Map<string, Selection>();
	while (existsSync(join(scopeDirectory(normalized), "events", `${result.head}.json`))) {
		const decoded = readEvolutionJSON(join(scopeDirectory(normalized), "events", `${result.head}.json`));
		// Library journal is a disk trust boundary, including the expected previous selection.
		if (!Check(policyEventSchema, decoded)) throw new Error("Invalid V2 library event.");
		const { id, ...payload } = decoded;
		if (
			id !== evolutionDigest(payload) ||
			decoded.parentId !== result.head ||
			!isDeepStrictEqual(decoded.scope, normalized)
		)
			throw new Error("V2 library event identity changed.");
		const key = `${decoded.kind}:${decoded.key}`;
		if (!isDeepStrictEqual(selected.get(key) ?? null, decoded.before))
			throw new Error("V2 library event has a different base selection.");
		if (decoded.after && (decoded.after.kind !== decoded.kind || decoded.after.key !== decoded.key))
			throw new Error("V2 event selection must retain its kind and key.");
		if (
			decoded.action === "auto_retire" &&
			(!decoded.before?.enabled ||
				decoded.after?.enabled ||
				decoded.before.id !== decoded.after?.id ||
				decoded.before.controlVersion !== decoded.after?.controlVersion)
		)
			throw new Error("V2 automatic retirement must retain its version and control identity.");
		if (decoded.after) selected.set(key, decoded.after);
		else selected.delete(key);
		result.events.push(decoded);
		result.head = decoded.id;
	}
	result.selections = [...selected.values()].sort((a, b) => `${a.kind}:${a.key}`.localeCompare(`${b.kind}:${b.key}`));
	return result;
}

/** Reads a revision and verifies both its Markdown files and its native evidence without changing either. */
export function readExperience(scope: EvolutionFactScope, id: string): Experience {
	if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Expected a V2 revision ID.");
	const normalized = normalizeEvolutionFactScope(scope);
	const directory = join(scopeDirectory(normalized), "revisions", id);
	const decoded = readEvolutionJSON(join(directory, "record.json"));
	if (!Check(experienceSchema, decoded)) throw new Error("Invalid V2 experience revision.");
	const { id: storedId, ...payload } = decoded;
	if (storedId !== id || evolutionDigest(payload) !== id || !isDeepStrictEqual(decoded.scope, normalized))
		throw new Error("V2 revision identity or scope changed.");
	verifyEvidence(normalized, decoded.evidence);
	verifyBodyEvidence(decoded.body, decoded.evidence);
	for (const [path, content] of experienceFiles(decoded)) {
		if (readFileSync(join(directory, path), "utf8") !== content)
			throw new Error(`V2 Markdown differs from its source-bound revision: ${path}`);
	}
	const referenceRoot = join(directory, "references");
	if (existsSync(referenceRoot)) {
		const expected = new Set(experienceFiles(decoded).map(([path]) => path));
		for (const entry of readdirSync(referenceRoot, {
			recursive: true,
			withFileTypes: true,
		})) {
			if (entry.isSymbolicLink()) throw new Error("V2 references cannot be symbolic links.");
			if (entry.isFile()) {
				const path = join(entry.parentPath, entry.name)
					.slice(directory.length + 1)
					.replaceAll("\\", "/");
				if (!expected.has(path)) throw new Error(`Unregistered V2 reference file: ${path}`);
			}
		}
	}
	return decoded;
}

/** Captures selected versions and isolates individual unavailable sources for inspection. */
export function captureLibrary(scope: EvolutionFactScope): LibrarySnapshot {
	const state = readLibraryState(scope);
	const items: LibrarySnapshot["items"] = [];
	const issues: LibrarySnapshot["issues"] = [];
	for (const selection of state.selections) {
		try {
			const record = readExperience(state.scope, selection.id);
			if (record.body.kind !== selection.kind || record.body.key !== selection.key)
				throw new Error("Selected V2 revision belongs to another key.");
			items.push({ selection, record });
		} catch (error) {
			issues.push({
				id: selection.id,
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return { ...state, items, issues };
}

/** Creates or revises one experience, retaining previous evidence and refusing stale or disabled targets. */
export function saveExperience(options: {
	scope: EvolutionFactScope;
	body: ExperienceBody;
	evidence: StoredEvidence[];
	baseVersion: string | null;
	/** Allows a non-review caller to publish a revision without activating it. */
	autoEnable?: boolean;
}): { record: Experience; event: PolicyEvent } {
	const state = readLibraryState(options.scope);
	const existing = state.selections.find((item) => item.kind === options.body.kind && item.key === options.body.key);
	if ((existing?.id ?? null) !== options.baseVersion)
		throw new Error("The V2 base version changed; read the target again.");
	if (existing && !existing.enabled) throw new Error("Disabled V2 experience requires an operator enable decision.");
	const parent = existing ? readExperience(state.scope, existing.id) : null;
	const evidence = [...(parent?.evidence ?? []), ...options.evidence];
	const unique = [...new Map(evidence.map((proof) => [evolutionDigest(proof), proof])).values()];
	verifyEvidence(state.scope, unique);
	verifyBodyEvidence(options.body, unique);
	verifyExperienceSafety(options.body, unique);
	const payload = {
		version: 2 as const,
		scope: state.scope,
		createdAt: new Date().toISOString(),
		parentId: existing?.id ?? null,
		status: "candidate" as const,
		effectiveness: "unmeasured" as const,
		body: options.body,
		evidence: unique,
	};
	const record: Experience = { ...payload, id: evolutionDigest(payload) };
	const directory = join(scopeDirectory(state.scope), "revisions", record.id);
	for (const [path, content] of experienceFiles(record)) publishText(join(directory, path), content);
	publishEvolutionJSON(join(directory, "record.json"), record);
	readExperience(state.scope, record.id);
	const after: Selection = {
		kind: record.body.kind,
		key: record.body.key,
		id: record.id,
		enabled: options.autoEnable ?? true,
		controlVersion: existing?.controlVersion ?? "initial",
	};
	const event = appendEvent(state, {
		action: "write",
		kind: after.kind,
		key: after.key,
		before: existing ?? null,
		after,
		reason: record.body.kind === "skill" ? record.body.decision.reason : "Source-bound memory revision.",
		targetEventId: null,
	});
	writeViews(state.scope);
	return { record, event };
}

/** Changes activation or explicitly selects a source-checked version without rewriting its files. */
export function selectExperience(
	scope: EvolutionFactScope,
	id: string,
	action: "enable" | "disable" | "select",
	reason: string,
): PolicyEvent {
	if (!reason.trim()) throw new Error("An operator decision requires a reason.");
	const state = readLibraryState(scope);
	const record = readExperience(state.scope, id);
	const before =
		state.selections.find((item) => item.kind === record.body.kind && item.key === record.body.key) ?? null;
	if (action !== "select" && before?.id !== id)
		throw new Error("Enable or disable the selected revision, or select it first.");
	const after: Selection = {
		kind: record.body.kind,
		key: record.body.key,
		id,
		enabled: action === "disable" ? false : action === "enable" ? true : (before?.enabled ?? true),
		controlVersion: randomUUID(),
	};
	if (after.enabled) verifyExperienceSafety(record.body, record.evidence);
	const event = appendEvent(state, {
		action: action === "select" ? "select" : "enable",
		kind: after.kind,
		key: after.key,
		before,
		after,
		reason,
		targetEventId: null,
	});
	writeViews(state.scope);
	return event;
}

/** Automatically disables a still-current version without invalidating its pinned session snapshot. */
export function retireExperience(
	scope: EvolutionFactScope,
	id: string,
	controlVersion: string,
	reason: string,
): PolicyEvent | null {
	const state = readLibraryState(scope);
	const before = state.selections.find((item) => item.id === id);
	if (!before?.enabled || before.controlVersion !== controlVersion) return null;
	const after: Selection = { ...before, enabled: false };
	const event = appendEvent(state, {
		action: "auto_retire",
		kind: before.kind,
		key: before.key,
		before,
		after,
		reason,
		targetEventId: null,
	});
	writeViews(state.scope);
	return event;
}

/** Rolls back only an unchanged target selection and retains the complete audit chain and Markdown revisions. */
export function rollbackExperience(scope: EvolutionFactScope, id: string, reason: string): PolicyEvent {
	if (!reason.trim()) throw new Error("A rollback requires a reason.");
	const state = readLibraryState(scope);
	const target = state.events.find((event) => event.id === id);
	if (!target || state.events.some((event) => event.action === "rollback" && event.targetEventId === id))
		throw new Error("Unknown or already rolled back V2 event.");
	const current = state.selections.find((item) => item.kind === target.kind && item.key === target.key) ?? null;
	if (!isDeepStrictEqual(current, target.after))
		throw new Error("Later changes prevent rollback of this V2 selection.");
	if (target.before) {
		const previous = readExperience(state.scope, target.before.id);
		if (target.before.enabled) verifyExperienceSafety(previous.body, previous.evidence);
	}
	const event = appendEvent(state, {
		action: "rollback",
		kind: target.kind,
		key: target.key,
		before: current,
		after: target.before ? { ...target.before, controlVersion: randomUUID() } : null,
		reason,
		targetEventId: id,
	});
	writeViews(state.scope);
	return event;
}

/** Keeps a session's versions pinned while honoring subsequent operator changes and source invalidation. */
export function readSnapshotExperience(snapshot: LibrarySnapshot, id: string): Experience {
	const item = snapshot.items.find((entry) => entry.record.id === id && entry.selection.enabled);
	if (!item) throw new Error("Experience is outside this session's enabled snapshot.");
	const state = readLibraryState(snapshot.scope);
	const current = state.selections.find(
		(entry) => entry.kind === item.selection.kind && entry.key === item.selection.key,
	);
	const retiredAutomatically =
		state.events.findLast((event) => event.kind === item.selection.kind && event.key === item.selection.key)?.action ===
		"auto_retire";
	if (
		!current ||
		current.controlVersion !== item.selection.controlVersion ||
		(!current.enabled && !retiredAutomatically)
	)
		throw new Error("An operator changed this experience after the session snapshot.");
	return readExperience(snapshot.scope, id);
}

/** Returns the real files backing a version, including safe topical references. */
export function experienceFiles(record: Experience): [string, string][] {
	if (record.body.kind === "memory") return [["memory.md", `${record.body.content}\n`]];
	const body = record.body;
	const content = [
		"---",
		`name: ${body.key}`,
		`description: ${JSON.stringify(body.whenToUse)}`,
		"---",
		"",
		`# ${body.title}`,
		"",
		"历史候选技能，效果未评测；当前用户要求和最新工具反馈优先。",
		"",
		"## 适用条件",
		body.whenToUse,
		"",
		"## 操作步骤",
		body.procedure,
		...(body.steps ?? []).flatMap((step, index) => [
			`\n### ${index + 1}. ${step.support === "observed" ? "有执行记录" : "下次待核查"}`,
			`条件：${step.condition}`,
			`行动：${step.action}`,
			`完成检查：${step.check}`,
			`证据：${step.evidenceRefs.join("、")}`,
		]),
		"",
		"## 注意事项",
		body.pitfalls,
		"",
		"## 完成检查",
		body.verification,
		"",
		"## 需要工具",
		body.toolNames.join("、"),
		"",
		"## 必要记忆",
		body.requiredMemoryKeys.join("、") || "无",
		"",
		...body.references.flatMap((reference) => [`参考文件：${reference.path}`]),
		"",
	].join("\n");
	return [
		["SKILL.md", content],
		...body.references.map((reference): [string, string] => [reference.path, `${reference.content}\n`]),
	];
}

function appendEvent(
	state: LibraryState,
	change: Pick<PolicyEvent, "action" | "kind" | "key" | "before" | "after" | "reason" | "targetEventId">,
): PolicyEvent {
	const payload = {
		version: 2 as const,
		parentId: state.head,
		scope: state.scope,
		createdAt: new Date().toISOString(),
		...change,
	};
	const event: PolicyEvent = { ...payload, id: evolutionDigest(payload) };
	// Only one complete child can claim this parent, even across independent Pi processes.
	if (!publishEvolutionJSON(join(scopeDirectory(state.scope), "events", `${state.head}.json`), event))
		throw new Error("The V2 library changed concurrently; read the target again.");
	return event;
}

function writeViews(scope: EvolutionFactScope): void {
	const snapshot = captureLibrary(scope);
	const directory = join(scopeDirectory(scope), "views", snapshot.head);
	for (const target of ["memory", "user"] as const) {
		const items = snapshot.items.filter(
			(item) => item.selection.enabled && item.record.body.kind === "memory" && item.record.body.target === target,
		);
		const content = [
			`# ${target === "user" ? "USER" : "MEMORY"}`,
			"",
			`只读阅读视图；请通过管理工具更新来源绑定的记录。版本：${snapshot.head}`,
			"",
			...items.flatMap(({ record }) =>
				record.body.kind === "memory"
					? [`## ${record.body.key}`, "", record.body.content, "", `版本：${record.id}`, ""]
					: [],
			),
		].join("\n");
		publishText(join(directory, target === "user" ? "USER.md" : "MEMORY.md"), content);
	}
	publishEvolutionJSON(join(directory, "manifest.json"), {
		head: snapshot.head,
		records: snapshot.items.map((item) => item.record.id),
		issues: snapshot.issues,
	});
}

function publishText(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = join(dirname(path), `.pending-${randomUUID()}`);
	try {
		writeFileSync(temporary, content, { encoding: "utf8", flag: "wx" });
		try {
			linkSync(temporary, path);
		} catch (error) {
			if (error === null || typeof error !== "object" || !("code" in error) || error.code !== "EEXIST") throw error;
			if (readFileSync(path, "utf8") !== content)
				throw new Error("Immutable V2 Markdown already has different bytes.");
		}
	} finally {
		rmSync(temporary, { force: true });
	}
}
