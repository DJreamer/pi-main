/** Stores scoped fact observations and rechecks their quoted tool evidence on read. */

import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ToolCall } from "@earendil-works/pi-ai";
import { parseSessionEntries, type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

export interface EvolutionFactScope {
	projectRoot: string;
	providerId: string;
	serviceId: string;
	interfaceVersion: string;
}

export interface EvolutionFactSource {
	sessionId: string;
	sessionFile: string;
	beforeRunEntryId: string | null;
	sourceSummaryEntryId: string;
}

const nonBlankString = Type.String({ pattern: "\\S" });
export const evolutionFactScopeSchema = Type.Object(
	{
		projectRoot: nonBlankString,
		providerId: nonBlankString,
		serviceId: nonBlankString,
		interfaceVersion: nonBlankString,
	},
	{ additionalProperties: false },
);

export const evolutionFactSourceSchema = Type.Object(
	{
		sessionId: nonBlankString,
		sessionFile: nonBlankString,
		beforeRunEntryId: Type.Union([nonBlankString, Type.Null()]),
		sourceSummaryEntryId: nonBlankString,
	},
	{ additionalProperties: false },
);

export const evolutionFactSchema = Type.Object(
	{
		key: nonBlankString,
		value: Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]),
		statement: nonBlankString,
		beforeAction: nonBlankString,
		evidence: Type.Array(
			Type.Object(
				{ entryId: nonBlankString, toolCallId: nonBlankString, toolName: nonBlankString, quote: nonBlankString },
				{ additionalProperties: false },
			),
			{ minItems: 1, uniqueItems: true },
		),
	},
	{ additionalProperties: false },
);

export type EvolutionFact = Static<typeof evolutionFactSchema>;

export interface EvolutionFactRun {
	scope: EvolutionFactScope;
	source: EvolutionFactSource;
	entries: SessionEntry[];
	sourceDigest: string;
}

const storedFactSchema = Type.Object(
	{
		version: Type.Literal(1),
		id: Type.String({ pattern: "^[a-f0-9]{64}$" }),
		createdAt: nonBlankString,
		status: Type.Literal("candidate"),
		effectiveness: Type.Literal("unmeasured"),
		scope: evolutionFactScopeSchema,
		source: evolutionFactSourceSchema,
		sourceDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
		fact: evolutionFactSchema,
	},
	{ additionalProperties: false },
);

export type StoredEvolutionFact = Static<typeof storedFactSchema>;
export type SaveEvolutionFactResult = {
	status: "created" | "existing";
	filePath: string;
	record: StoredEvolutionFact;
};

/** Accepts untrusted proposal data, binds host-owned scope/source, and publishes one immutable observation per key/run. */
export function saveEvolutionFact(
	scope: EvolutionFactScope,
	proposal: unknown,
	source: EvolutionFactSource,
	expectedSourceDigest?: string,
): SaveEvolutionFactResult {
	// Model/wire boundary: proposals cannot supply status, effectiveness, scope, source, or timestamps.
	if (!Check(evolutionFactSchema, proposal)) throw new Error("Fact proposal must match the observation schema.");
	const run = readEvolutionFactRun(scope, source);
	if (expectedSourceDigest !== undefined && run.sourceDigest !== expectedSourceDigest) {
		throw new Error("The selected source run changed during fact extraction.");
	}
	verifyEvolutionFactEvidence(proposal, run.entries);
	const record: StoredEvolutionFact = {
		version: 1,
		id: observationId(run.scope, run.source, proposal.key),
		createdAt: new Date().toISOString(),
		status: "candidate",
		effectiveness: "unmeasured",
		scope: run.scope,
		source: run.source,
		sourceDigest: run.sourceDigest,
		fact: proposal,
	};
	const directory = factsDirectory(run.scope);
	const filePath = join(directory, `${record.id}.json`);
	mkdirSync(directory, { recursive: true });
	const temporaryFile = join(directory, `.pending-${randomUUID()}`);
	let existing = false;
	try {
		writeFileSync(temporaryFile, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
		try {
			// Publish complete bytes without replacing an existing observation, even across concurrent processes.
			linkSync(temporaryFile, filePath);
		} catch (error) {
			if (!hasFileCode(error, "EEXIST")) throw error;
			existing = true;
		}
	} finally {
		rmSync(temporaryFile, { force: true });
	}
	const stored = readEvolutionFact(run.scope, record.id);
	if (
		!isDeepStrictEqual(stored.source, record.source) ||
		stored.sourceDigest !== record.sourceDigest ||
		!isDeepStrictEqual(stored.fact, record.fact)
	) {
		throw new Error("A different fact or source is already stored for this observation.");
	}
	return { status: existing ? "existing" : "created", filePath, record: stored };
}

/** Reads an observation by scope/id and checks its identity and source without rewriting the original session. */
export function readEvolutionFact(scope: EvolutionFactScope, id: string): StoredEvolutionFact {
	// Identity policy: callers supply a hash, never a path or path fragment.
	if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Fact ID must be a SHA-256 observation ID.");
	const normalizedScope = normalizeEvolutionFactScope(scope);
	const filePath = join(factsDirectory(normalizedScope), `${id}.json`);
	const decoded: unknown = JSON.parse(readFileSync(filePath, "utf8"));
	// Disk boundary: edited records must satisfy the same envelope and proposal policy as new observations.
	if (!Check(storedFactSchema, decoded)) throw new Error("Expected a version 1 fact observation.");
	if (
		!isDeepStrictEqual(decoded.scope, normalizedScope) ||
		decoded.id !== id ||
		observationId(normalizedScope, decoded.source, decoded.fact.key) !== id
	) {
		throw new Error("Fact identity and scope must match their storage location.");
	}
	if (!isAbsolute(decoded.source.sessionFile)) throw new Error("Fact source session path must be absolute.");
	const run = readEvolutionFactRun(normalizedScope, decoded.source);
	verifyEvolutionFactEvidence(decoded.fact, run.entries);
	if (run.sourceDigest !== decoded.sourceDigest) {
		throw new Error("The selected source run changed after this observation was saved.");
	}
	return decoded;
}

/** Lists observations in exactly one scope; a missing library is empty and invalid records raise an error. */
export function listEvolutionFacts(scope: EvolutionFactScope): StoredEvolutionFact[] {
	const normalizedScope = normalizeEvolutionFactScope(scope);
	return listEvolutionFactIds(normalizedScope).map((id) => readEvolutionFact(normalizedScope, id));
}

/** Lists scoped observation IDs without reading their contents so callers can isolate individual read failures. */
export function listEvolutionFactIds(scope: EvolutionFactScope): string[] {
	const normalizedScope = normalizeEvolutionFactScope(scope);
	let files: string[];
	try {
		files = readdirSync(factsDirectory(normalizedScope));
	} catch (error) {
		if (hasFileCode(error, "ENOENT")) return [];
		throw error;
	}
	return files
		.filter((file) => /^[a-f0-9]{64}\.json$/.test(file))
		.sort()
		.map((file) => file.slice(0, -5));
}

/** Resolves project aliases and enforces the decided service-identifier policy. */
export function normalizeEvolutionFactScope(scope: EvolutionFactScope): EvolutionFactScope {
	// Scope identity policy: service identifiers have no implicit whitespace aliases; paths use their real location.
	for (const value of [scope.providerId, scope.serviceId, scope.interfaceVersion]) {
		if (!value.trim() || value !== value.trim()) throw new Error("Scope identifiers must be nonblank and trimmed.");
	}
	return {
		projectRoot: realpathSync.native(resolve(scope.projectRoot)),
		providerId: scope.providerId,
		serviceId: scope.serviceId,
		interfaceVersion: scope.interfaceVersion,
	};
}

function observationId(scope: EvolutionFactScope, source: EvolutionFactSource, key: string): string {
	return digest([scope, source.sessionId, source.sourceSummaryEntryId, key]);
}

function factsDirectory(scope: EvolutionFactScope): string {
	return join(scope.projectRoot, ".pi", "evolution", "facts", digest(scope));
}

/** Loads one native branch window and binds canonical scope/source before a model request or write. */
export function readEvolutionFactRun(scope: EvolutionFactScope, source: EvolutionFactSource): EvolutionFactRun {
	const normalizedScope = normalizeEvolutionFactScope(scope);
	const normalizedSource: EvolutionFactSource = {
		sessionId: source.sessionId,
		sessionFile: resolve(source.sessionFile),
		beforeRunEntryId: source.beforeRunEntryId,
		sourceSummaryEntryId: source.sourceSummaryEntryId,
	};
	const entries = parseSessionEntries(readFileSync(normalizedSource.sessionFile, "utf8"));
	const header = entries.find((entry) => entry.type === "session");
	if (!header || header.id !== source.sessionId) throw new Error("Fact source session ID does not match.");
	const cwd = relative(normalizedScope.projectRoot, realpathSync.native(header.cwd));
	if (isAbsolute(cwd) || cwd === ".." || cwd.startsWith(`..${sep}`)) {
		throw new Error("Fact source session must belong to the scoped project.");
	}
	const session = SessionManager.inMemory(header.cwd, undefined, entries);
	const branch = session.getBranch(source.sourceSummaryEntryId);
	const summary = branch.at(-1);
	if (
		summary?.id !== source.sourceSummaryEntryId ||
		summary.type !== "custom" ||
		summary.customType !== "evolution-run"
	) {
		throw new Error("Fact source must end at the selected evolution-run summary.");
	}
	const boundary =
		source.beforeRunEntryId === null ? -1 : branch.findIndex((entry) => entry.id === source.beforeRunEntryId);
	if (source.beforeRunEntryId !== null && boundary < 0)
		throw new Error("Fact source boundary is outside the selected branch.");
	const window = branch.slice(boundary + 1);
	return { scope: normalizedScope, source: normalizedSource, entries: window, sourceDigest: digest(window) };
}

/** Checks schema-validated references and quotes against the selected native tool results without writing. */
export function verifyEvolutionFactEvidence(fact: EvolutionFact, entries: SessionEntry[]): void {
	verifyEvolutionToolEvidence(fact.evidence, entries);
}

/** Verifies schema-checked tool citations for both facts and learned procedures. */
export function verifyEvolutionToolEvidence(evidence: EvolutionFact["evidence"], entries: SessionEntry[]): void {
	for (const proof of evidence) {
		const resultIndex = entries.findIndex((entry) => entry.id === proof.entryId);
		const result = entries[resultIndex];
		if (
			result?.type !== "message" ||
			result.message.role !== "toolResult" ||
			result.message.toolCallId !== proof.toolCallId ||
			result.message.toolName !== proof.toolName
		) {
			throw new Error("Fact evidence must identify a matching tool result inside the selected run.");
		}
		const calls = entries
			.slice(0, resultIndex)
			.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "assistant"
					? entry.message.content.filter(
							(part): part is ToolCall => part.type === "toolCall" && part.id === proof.toolCallId,
						)
					: [],
			);
		if (calls.length !== 1 || calls[0].name !== proof.toolName) {
			throw new Error("Fact evidence must have one preceding call to the named tool.");
		}
		const text = result.message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join("\n");
		if (!text.includes(proof.quote))
			throw new Error("Fact evidence quote does not appear in its original tool result.");
	}
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function hasFileCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}
