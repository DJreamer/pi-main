/** Stores candidate proposals with their source boundaries and rechecks evidence on read. */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { buildRunReflectionInput, type RunReflectionInput } from "./run-reflection-input.ts";
import {
	parseRunReflectionOutput,
	type RunReflectionCandidate,
	type RunReflectionOutput,
	verifyRunReflectionCandidate,
} from "./run-reflection-output.ts";

export interface ReflectionCandidateSource {
	sessionId: string;
	sessionFile: string;
	beforeRunEntryId: string | null;
}

export interface StoredReflectionCandidate {
	version: 1;
	createdAt: string;
	source: ReflectionCandidateSource;
	candidate: RunReflectionCandidate;
}

export type SaveReflectionCandidateResult =
	| { status: "skipped" }
	| { status: "created" | "existing"; filePath: string; record: StoredReflectionCandidate };

/** Saves a candidate once per source, reuses equal content, and rejects conflicting content. */
export function saveReflectionCandidate(
	directory: string,
	output: RunReflectionOutput,
	source: ReflectionCandidateSource,
): SaveReflectionCandidateResult {
	if (output.status === "none") return { status: "skipped" };
	const normalizedSource: ReflectionCandidateSource = {
		sessionId: source.sessionId,
		sessionFile: resolve(source.sessionFile),
		beforeRunEntryId: source.beforeRunEntryId,
	};
	verifyRunReflectionCandidate(output, readSourceInput(normalizedSource, output.sourceSummaryEntryId));
	const record: StoredReflectionCandidate = {
		version: 1,
		createdAt: new Date().toISOString(),
		source: normalizedSource,
		candidate: output,
	};
	const key = createHash("sha256")
		.update(JSON.stringify([normalizedSource.sessionId, output.sourceSummaryEntryId]))
		.digest("hex");
	const filePath = join(resolve(directory), `${key}.json`);
	mkdirSync(dirname(filePath), { recursive: true });
	try {
		writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
	} catch (error) {
		// Filesystem errors are untyped; only an existing file selects the duplicate/conflict path.
		if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
		const existing = readReflectionCandidate(filePath);
		if (!isDeepStrictEqual(existing.source, normalizedSource) || !isDeepStrictEqual(existing.candidate, output)) {
			throw new Error("A different candidate or source is already stored for this run.");
		}
		return { status: "existing", filePath, record: existing };
	}
	return { status: "created", filePath, record: readReflectionCandidate(filePath) };
}

const nonBlankString = Type.String({ pattern: "\\S" });
const storedCandidateEnvelopeSchema = Type.Object(
	{
		version: Type.Literal(1),
		createdAt: nonBlankString,
		source: Type.Object(
			{
				sessionId: nonBlankString,
				sessionFile: nonBlankString,
				beforeRunEntryId: Type.Union([nonBlankString, Type.Null()]),
			},
			{ additionalProperties: false },
		),
		// The remaining candidate fields are checked by the reflection-output parser.
		candidate: Type.Object({ sourceSummaryEntryId: nonBlankString }, { additionalProperties: true }),
	},
	{ additionalProperties: false },
);

/** Reads a record and verifies its candidate against the original session without rewriting that session. */
export function readReflectionCandidate(filePath: string): StoredReflectionCandidate {
	// Candidate files are persisted input, including files that may have been edited since writing.
	const decoded: unknown = JSON.parse(readFileSync(filePath, "utf8"));
	if (!Check(storedCandidateEnvelopeSchema, decoded)) {
		throw new Error("Stored candidate must match the version 1 envelope schema.");
	}
	const { sourceSummaryEntryId, ...proposal } = decoded.candidate;
	const input = readSourceInput(decoded.source, sourceSummaryEntryId);
	const candidate = parseRunReflectionOutput(JSON.stringify(proposal), input);
	if (candidate.status !== "candidate") {
		throw new Error("Stored reflection record must contain a candidate.");
	}
	return { version: 1, createdAt: decoded.createdAt, source: decoded.source, candidate };
}

function readSourceInput(source: ReflectionCandidateSource, summaryEntryId: string): RunReflectionInput {
	if (!isAbsolute(source.sessionFile)) {
		throw new Error("The source session path must be absolute.");
	}
	const entries = parseSessionEntries(readFileSync(source.sessionFile, "utf8"));
	// inMemory can load existing entries without open()'s empty-file initialization or disk migrations.
	const session = SessionManager.inMemory(dirname(source.sessionFile), undefined, entries);
	if (session.getSessionId() !== source.sessionId) {
		throw new Error("The source session ID does not match the stored source.");
	}
	return buildRunReflectionInput(session, source.beforeRunEntryId, summaryEntryId);
}
