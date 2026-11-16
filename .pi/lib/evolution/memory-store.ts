/** Stores source-checked learned procedures and explicit user preferences as immutable candidate observations. */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import {
	type EvolutionFactScope,
	type EvolutionFactSource,
	evolutionFactSchema,
	evolutionFactScopeSchema,
	evolutionFactSourceSchema,
	normalizeEvolutionFactScope,
	readEvolutionFactRun,
	verifyEvolutionToolEvidence,
} from "./fact-store.ts";
import { evolutionDigest, isMissingEvolutionFile, publishEvolutionJSON, readEvolutionJSON } from "./storage.ts";

const text = Type.String({ pattern: "\\S", maxLength: 2000 });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
export const evolutionSkillSchema = Type.Object(
	{
		kind: Type.Literal("skill"),
		key: text,
		title: text,
		whenToUse: text,
		steps: Type.Array(text, { minItems: 1, maxItems: 8 }),
		checks: Type.Array(text, { minItems: 1, maxItems: 4 }),
		avoidWhen: Type.Array(text, { maxItems: 4 }),
		toolNames: Type.Array(text, { minItems: 1, maxItems: 8, uniqueItems: true }),
		factKeys: Type.Array(text, { maxItems: 8, uniqueItems: true }),
		evidence: evolutionFactSchema.properties.evidence,
	},
	{ additionalProperties: false },
);
export const evolutionPreferenceSchema = Type.Object(
	{
		kind: Type.Literal("preference"),
		key: text,
		instruction: text,
		appliesTo: text,
		evidence: Type.Array(Type.Object({ entryId: text, quote: text }, { additionalProperties: false }), {
			minItems: 1,
			maxItems: 3,
		}),
	},
	{ additionalProperties: false },
);
export const evolutionMemorySchema = Type.Union([evolutionSkillSchema, evolutionPreferenceSchema]);
export type EvolutionMemory = Static<typeof evolutionMemorySchema>;
export type EvolutionMemoryKind = EvolutionMemory["kind"];

const storedSchema = Type.Object(
	{
		version: Type.Literal(1),
		id: hash,
		createdAt: text,
		status: Type.Literal("candidate"),
		effectiveness: Type.Literal("unmeasured"),
		scope: evolutionFactScopeSchema,
		source: evolutionFactSourceSchema,
		sourceDigest: hash,
		memory: evolutionMemorySchema,
	},
	{ additionalProperties: false },
);
export type StoredEvolutionMemory = Static<typeof storedSchema>;
export interface SaveEvolutionMemoryResult {
	status: "created" | "existing";
	filePath: string;
	record: StoredEvolutionMemory;
}

/** Finds an explicit preference marker; it is an eligibility rule, not proof of the user's intent. */
export function hasExplicitEvolutionPreference(text: string): boolean {
	return /以后|今后|始终|永远|默认|请记住|从现在起|偏好|always\b|from now on|remember that|by default|\bprefer\b/iu.test(
		text,
	);
}

/** Validates citations against native roles and actual declared calls before any write. */
export function verifyEvolutionMemoryEvidence(memory: EvolutionMemory, entries: SessionEntry[]): void {
	if (memory.kind === "preference") {
		for (const proof of memory.evidence) {
			const entry = entries.find((item) => item.id === proof.entryId);
			if (entry?.type !== "message" || entry.message.role !== "user")
				throw new Error("Preference evidence must quote a native user message.");
			const content =
				typeof entry.message.content === "string"
					? entry.message.content
					: entry.message.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n");
			if (!content.includes(proof.quote) || !hasExplicitEvolutionPreference(proof.quote))
				throw new Error("Preference evidence must retain an explicit user preference verbatim.");
		}
		return;
	}
	verifyEvolutionToolEvidence(memory.evidence, entries);
	const called = new Set(
		entries.flatMap((entry) =>
			entry.type === "message" && entry.message.role === "assistant"
				? entry.message.content.filter((part) => part.type === "toolCall").map((part) => part.name)
				: [],
		),
	);
	if (memory.toolNames.some((name) => !called.has(name)))
		throw new Error("A skill cannot introduce tools absent from its source run.");
	if (
		!memory.evidence.some((proof) =>
			entries.some(
				(entry) =>
					entry.id === proof.entryId &&
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					!entry.message.isError,
			),
		)
	) {
		throw new Error("A learned skill needs at least one successful native tool result.");
	}
}

export function saveEvolutionMemory(
	scope: EvolutionFactScope,
	proposal: unknown,
	source: EvolutionFactSource,
	expectedSourceDigest?: string,
): SaveEvolutionMemoryResult {
	// Model/wire boundary: scope, provenance, status, and timestamps remain host-owned.
	if (!Check(evolutionMemorySchema, proposal))
		throw new Error("Memory proposal must match the skill/preference schema.");
	const run = readEvolutionFactRun(scope, source);
	if (expectedSourceDigest !== undefined && expectedSourceDigest !== run.sourceDigest)
		throw new Error("The memory source changed during extraction.");
	verifyEvolutionMemoryEvidence(proposal, run.entries);
	const record: StoredEvolutionMemory = {
		version: 1,
		id: memoryId(run.scope, run.source, proposal),
		createdAt: new Date().toISOString(),
		status: "candidate",
		effectiveness: "unmeasured",
		scope: run.scope,
		source: run.source,
		sourceDigest: run.sourceDigest,
		memory: proposal,
	};
	const filePath = join(memoryDirectory(run.scope), `${record.id}.json`);
	const created = publishEvolutionJSON(filePath, record);
	const stored = readEvolutionMemory(run.scope, record.id);
	if (
		!isDeepStrictEqual(stored.memory, proposal) ||
		!isDeepStrictEqual(stored.source, record.source) ||
		stored.sourceDigest !== run.sourceDigest
	) {
		throw new Error("Different content is already stored for this memory observation.");
	}
	return { status: created ? "created" : "existing", filePath, record: stored };
}

export function readEvolutionMemory(scope: EvolutionFactScope, id: string): StoredEvolutionMemory {
	if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Memory ID must be a SHA-256 observation ID.");
	const normalized = normalizeEvolutionFactScope(scope);
	const decoded = readEvolutionJSON(join(memoryDirectory(normalized), `${id}.json`));
	// Disk boundary: edited envelopes and proposals must retain their storage identity and original evidence.
	if (!Check(storedSchema, decoded)) throw new Error("Expected a version 1 learned memory.");
	if (
		decoded.id !== id ||
		!isDeepStrictEqual(decoded.scope, normalized) ||
		memoryId(normalized, decoded.source, decoded.memory) !== id
	)
		throw new Error("Memory identity must match its scope and storage location.");
	const run = readEvolutionFactRun(normalized, decoded.source);
	if (run.sourceDigest !== decoded.sourceDigest) throw new Error("The learned memory source changed after saving.");
	verifyEvolutionMemoryEvidence(decoded.memory, run.entries);
	return decoded;
}

export function listEvolutionMemoryIds(scope: EvolutionFactScope): string[] {
	const normalized = normalizeEvolutionFactScope(scope);
	try {
		return readdirSync(memoryDirectory(normalized))
			.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
			.sort()
			.map((name) => name.slice(0, -5));
	} catch (error) {
		if (isMissingEvolutionFile(error)) return [];
		throw error;
	}
}

function memoryDirectory(scope: EvolutionFactScope): string {
	return join(scope.projectRoot, ".pi", "evolution", "memories", evolutionDigest(scope));
}

function memoryId(scope: EvolutionFactScope, source: EvolutionFactSource, memory: EvolutionMemory): string {
	return evolutionDigest([scope, memory.kind, source.sessionId, source.sourceSummaryEntryId, memory.key]);
}
