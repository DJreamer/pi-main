/** Rechecks value conflicts through host-owned read-only observers and preserves source-linked correction relations. */

import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { getEvolutionFactKnowledgeSnapshot, readEvolutionFactKnowledge } from "./fact-knowledge.ts";
import {
	type EvolutionFact,
	type EvolutionFactScope,
	type EvolutionFactSource,
	evolutionFactSchema,
	evolutionFactScopeSchema,
	listEvolutionFacts,
	normalizeEvolutionFactScope,
	readEvolutionFactRun,
	type StoredEvolutionFact,
	saveEvolutionFact,
	verifyEvolutionFactEvidence,
} from "./fact-store.ts";
import { evolutionStageAttemptPath, evolutionStageRetryPath, readEvolutionStage } from "./stage-history.ts";

export interface EvolutionFactFreshObservation {
	source: EvolutionFactSource;
	fact: unknown;
}

/** A host-reviewed read-only tool and interpretation policy for exactly one fact key and its applicable conditions. */
export interface EvolutionFactReobserver {
	id: string;
	key: string;
	toolName: string;
	accepts: (fact: EvolutionFact) => boolean;
	observe: (input: {
		scope: EvolutionFactScope;
		toolCallId: string;
		signal: AbortSignal;
	}) => Promise<EvolutionFactFreshObservation>;
}

export const evolutionFactReobservationBudget = { maxAttempts: 1, maxToolCalls: 1, timeoutMs: 30_000 } as const;

const hashSchema = Type.String({ pattern: "^[a-f0-9]{64}$" });
const nonBlankString = Type.String({ pattern: "\\S" });
const observerSchema = Type.Object({ id: nonBlankString, toolName: nonBlankString }, { additionalProperties: false });
const observationReferenceSchema = Type.Object(
	{ id: hashSchema, sourceDigest: hashSchema, factDigest: hashSchema },
	{ additionalProperties: false },
);
const attemptSchema = Type.Object(
	{
		version: Type.Literal(1),
		baseVersionId: hashSchema,
		attemptId: Type.Optional(hashSchema),
		scope: evolutionFactScopeSchema,
		key: nonBlankString,
		probeId: nonBlankString,
		observer: observerSchema,
		createdAt: nonBlankString,
		budget: Type.Object(
			{ maxAttempts: Type.Literal(1), maxToolCalls: Type.Literal(1), timeoutMs: Type.Literal(30_000) },
			{ additionalProperties: false },
		),
		observations: Type.Array(observationReferenceSchema, { minItems: 2 }),
	},
	{ additionalProperties: false },
);
const correctionSchema = Type.Object(
	{
		version: Type.Literal(1),
		id: hashSchema,
		attemptId: Type.Optional(hashSchema),
		createdAt: nonBlankString,
		scope: evolutionFactScopeSchema,
		key: nonBlankString,
		observations: Type.Array(observationReferenceSchema, { minItems: 3 }),
		baseVersionId: hashSchema,
		representativeId: hashSchema,
		probeId: nonBlankString,
		observer: observerSchema,
		status: Type.Literal("candidate"),
		effectiveness: Type.Literal("unmeasured"),
		reason: nonBlankString,
	},
	{ additionalProperties: false },
);

const reobservationSchema = Type.Object(
	{
		version: Type.Literal(1),
		baseVersionId: hashSchema,
		createdAt: nonBlankString,
		attemptId: Type.Optional(hashSchema),
		scope: evolutionFactScopeSchema,
		key: nonBlankString,
		probeId: nonBlankString,
		observer: observerSchema,
		savedObservationId: Type.Union([hashSchema, Type.Null()]),
		decision: Type.Union([
			Type.Object(
				{ status: Type.Literal("corrected"), correctionVersionId: hashSchema, reason: nonBlankString },
				{ additionalProperties: false },
			),
			Type.Object(
				{ status: Type.Union([Type.Literal("rejected"), Type.Literal("error")]), reason: nonBlankString },
				{ additionalProperties: false },
			),
		]),
		response: Type.Unknown(),
		durationMs: Type.Number({ minimum: 0 }),
	},
	{ additionalProperties: false },
);

export type EvolutionFactCorrection = Static<typeof correctionSchema>;
export type EvolutionFactReobservationRecord = Static<typeof reobservationSchema>;
export type EvolutionFactReobservationResult =
	| { status: "completed" | "existing"; record: EvolutionFactReobservationRecord; resultFile: string }
	| { status: "already-corrected"; correction: EvolutionFactCorrection }
	| { status: "reserved"; attemptFile: string }
	| { status: "not-applicable"; reason: string };

/** Rechecks one complete value-conflict version at most once, without asking a model to choose the new value. */
export async function reobserveEvolutionFactConflict(options: {
	scope: EvolutionFactScope;
	observer: EvolutionFactReobserver;
	signal?: AbortSignal;
	retry?: boolean;
}): Promise<EvolutionFactReobservationResult> {
	const started = performance.now();
	const scope = normalizeEvolutionFactScope(options.scope);
	const observer = options.observer;
	const key = observer.key;
	const records = listEvolutionFacts(scope).filter((record) => record.fact.key === key);
	if (records.length === 0) return { status: "not-applicable", reason: "No observations exist for this key." };
	const correction = readEvolutionFactCorrection(scope, key, records);
	if (correction) return { status: "already-corrected", correction };
	const base = readEvolutionFactKnowledge(scope, key, records);
	if (base?.method !== "value-conflict" || base.decision.status !== "conflict") {
		return { status: "not-applicable", reason: "Reobservation requires a recorded value conflict." };
	}
	// Observer declaration policy: every old observation must fit the host's one decided set of conditions.
	if (!records.every((record) => observer.accepts(record.fact))) {
		return { status: "not-applicable", reason: "The observations do not all fit this observer's conditions." };
	}
	const directory = join(scope.projectRoot, ".pi", "evolution", "reobservations", digest(scope));
	const rootFile = join(directory, `${base.id}.json`);
	const previous = readReobservationRecord(rootFile, scope, key, base.id);
	if (previous && !options.retry)
		return { status: "existing", record: previous.record, resultFile: previous.resultFile };
	const resultFile = previous ? evolutionStageRetryPath(rootFile, previous.record) : rootFile;
	const attemptId = previous ? digest(previous.record) : undefined;
	const probeId = `reobserve-${randomUUID()}`;
	const observerInfo = { id: observer.id, toolName: observer.toolName };
	const attemptFile = evolutionStageAttemptPath(resultFile);
	if (
		!publishImmutable(attemptFile, {
			version: 1,
			baseVersionId: base.id,
			...(attemptId === undefined ? {} : { attemptId }),
			scope,
			key,
			probeId,
			observer: observerInfo,
			createdAt: new Date().toISOString(),
			budget: evolutionFactReobservationBudget,
			observations: base.observations,
		})
	) {
		return { status: "reserved", attemptFile };
	}
	let response: EvolutionFactFreshObservation | null = null;
	let savedObservationId: string | null = null;
	let decision: EvolutionFactReobservationRecord["decision"];
	try {
		options.signal?.throwIfAborted();
		const timeout = AbortSignal.timeout(evolutionFactReobservationBudget.timeoutMs);
		const signal = options.signal === undefined ? timeout : AbortSignal.any([timeout, options.signal]);
		response = await observer.observe({ scope, toolCallId: probeId, signal });
		signal.throwIfAborted();
		// Probe-result boundary: the host parses wire data, but the returned proposal still needs the fact schema.
		if (!Check(evolutionFactSchema, response.fact))
			throw new Error("Reobservation must return a valid fact proposal.");
		if (!observer.accepts(response.fact))
			throw new Error("The fresh observation does not fit the observer's conditions.");
		const run = readReobservationRun(scope, key, observer.toolName, probeId, response.source, response.fact);
		const before = listEvolutionFacts(scope).filter((record) => record.fact.key === key);
		if (getEvolutionFactKnowledgeSnapshot(scope, key, before).id !== base.id) {
			decision = { status: "rejected", reason: "The conflicting observation set changed during reobservation." };
		} else {
			const saved = saveEvolutionFact(scope, response.fact, run.source, run.sourceDigest);
			savedObservationId = saved.record.id;
			const after = listEvolutionFacts(scope).filter((record) => record.fact.key === key);
			const expected = getEvolutionFactKnowledgeSnapshot(scope, key, [...records, saved.record]);
			if (getEvolutionFactKnowledgeSnapshot(scope, key, after).id !== expected.id) {
				decision = {
					status: "rejected",
					reason: "The observation set changed while publishing the fresh observation.",
				};
			} else {
				const freshCorrection: EvolutionFactCorrection = {
					version: 1,
					...expected,
					...(attemptId === undefined ? {} : { attemptId }),
					createdAt: new Date().toISOString(),
					baseVersionId: base.id,
					representativeId: saved.record.id,
					probeId,
					observer: observerInfo,
					status: "candidate",
					effectiveness: "unmeasured",
					reason:
						"A fresh host-owned read-only observation corrects this conflicting candidate set within its declared conditions.",
				};
				if (!publishImmutable(correctionPath(scope, expected.id), freshCorrection)) {
					throw new Error("A correction already exists for this observation set.");
				}
				decision = { status: "corrected", correctionVersionId: expected.id, reason: freshCorrection.reason };
			}
		}
	} catch (error) {
		decision = { status: "error", reason: error instanceof Error ? error.message : String(error) };
	}
	const record: EvolutionFactReobservationRecord = {
		version: 1,
		baseVersionId: base.id,
		...(attemptId === undefined ? {} : { attemptId }),
		scope,
		key,
		probeId,
		observer: observerInfo,
		createdAt: new Date().toISOString(),
		savedObservationId,
		decision,
		response,
		durationMs: Math.round(performance.now() - started),
	};
	if (!publishImmutable(resultFile, record))
		throw new Error("A result already exists for this reobservation attempt.");
	return { status: "completed", record, resultFile };
}

/** Reads only a correction for this exact source-checked set and rechecks its old conflict and fresh native tool run. */
export function readEvolutionFactCorrection(
	scope: EvolutionFactScope,
	key: string,
	records: StoredEvolutionFact[],
): EvolutionFactCorrection | null {
	const snapshot = getEvolutionFactKnowledgeSnapshot(scope, key, records);
	let decoded: unknown;
	try {
		decoded = JSON.parse(readFileSync(correctionPath(scope, snapshot.id), "utf8"));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
		throw error;
	}
	// Correction-file boundary: edited relations must still bind one fresh native call to the complete old conflict.
	if (!Check(correctionSchema, decoded)) throw new Error("Expected a version 1 fact correction.");
	if (
		decoded.id !== snapshot.id ||
		!isDeepStrictEqual(decoded.scope, scope) ||
		decoded.key !== key ||
		!isDeepStrictEqual(decoded.observations, snapshot.observations)
	)
		throw new Error("Correction identity must match the complete current observation set.");
	const fresh = records.find((record) => record.id === decoded.representativeId);
	if (!fresh) throw new Error("Correction representative must belong to the current observation set.");
	const old = records.filter((record) => record.id !== decoded.representativeId);
	const base = old.length === 0 ? null : readEvolutionFactKnowledge(scope, key, old);
	if (base?.id !== decoded.baseVersionId || base.method !== "value-conflict" || base.decision.status !== "conflict") {
		throw new Error("A correction must retain its exact original value-conflict version.");
	}
	const rootFile = join(scope.projectRoot, ".pi", "evolution", "reobservations", digest(scope), `${base.id}.json`);
	const attemptFile = evolutionStageAttemptPath(
		decoded.attemptId === undefined ? rootFile : join(`${rootFile}.retries`, `${decoded.attemptId}.json`),
	);
	const attempt: unknown = JSON.parse(readFileSync(attemptFile, "utf8"));
	if (
		!Check(attemptSchema, attempt) ||
		attempt.baseVersionId !== base.id ||
		attempt.key !== key ||
		!isDeepStrictEqual(attempt.scope, scope) ||
		!isDeepStrictEqual(attempt.observations, base.observations) ||
		attempt.probeId !== decoded.probeId ||
		attempt.attemptId !== decoded.attemptId ||
		!isDeepStrictEqual(attempt.observer, decoded.observer)
	) {
		throw new Error("A correction must match the reserved read-only observation attempt.");
	}
	const run = readReobservationRun(scope, key, decoded.observer.toolName, decoded.probeId, fresh.source, fresh.fact);
	if (run.sourceDigest !== fresh.sourceDigest) throw new Error("The fresh correction source has changed.");
	return decoded;
}

const successfulProbeSummary = Type.Object({
	aborted: Type.Literal(false),
	toolCallCount: Type.Literal(1),
	toolErrorCount: Type.Literal(0),
});

function readReobservationRun(
	scope: EvolutionFactScope,
	key: string,
	toolName: string,
	probeId: string,
	source: EvolutionFactSource,
	fact: EvolutionFact,
) {
	if (
		fact.key !== key ||
		fact.evidence.length !== 1 ||
		fact.evidence[0].toolName !== toolName ||
		fact.evidence[0].toolCallId !== probeId
	) {
		throw new Error("Fresh evidence must identify this attempt's one declared read-only tool call and fact key.");
	}
	const run = readEvolutionFactRun(scope, source);
	verifyEvolutionFactEvidence(fact, run.entries);
	const calls = run.entries.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "assistant"
			? entry.message.content.filter((part) => part.type === "toolCall")
			: [],
	);
	const results = run.entries.flatMap((entry) =>
		entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
	);
	const summary = run.entries.at(-1);
	// Native-session boundary: an aborted, failed, extra-tool, or old run cannot certify a fresh read-only observation.
	if (
		calls.length !== 1 ||
		calls[0].id !== probeId ||
		calls[0].name !== toolName ||
		results.length !== 1 ||
		results[0].toolCallId !== probeId ||
		results[0].toolName !== toolName ||
		results[0].isError ||
		summary?.type !== "custom" ||
		!Check(successfulProbeSummary, summary.data)
	)
		throw new Error("Reobservation requires one successful, uncancelled native tool run.");
	return run;
}

function readReobservationRecord(filePath: string, scope: EvolutionFactScope, key: string, baseVersionId: string) {
	return readEvolutionStage(filePath, (decoded, attemptId) => {
		// Attempt-result boundary: changing observers never grants another request for an already reserved source set.
		if (
			!Check(reobservationSchema, decoded) ||
			decoded.baseVersionId !== baseVersionId ||
			decoded.key !== key ||
			!isDeepStrictEqual(decoded.scope, scope) ||
			(decoded.attemptId ?? null) !== attemptId
		) {
			throw new Error("Reobservation result must match its reserved conflict and scope.");
		}
		return decoded;
	});
}

function correctionPath(scope: EvolutionFactScope, id: string): string {
	return join(scope.projectRoot, ".pi", "evolution", "corrections", digest(scope), `${id}.json`);
}

function digest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function publishImmutable(filePath: string, value: unknown): boolean {
	mkdirSync(dirname(filePath), { recursive: true });
	const temporaryFile = `${filePath}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporaryFile, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
		try {
			linkSync(temporaryFile, filePath);
			return true;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
			throw error;
		}
	} finally {
		rmSync(temporaryFile, { force: true });
	}
}
