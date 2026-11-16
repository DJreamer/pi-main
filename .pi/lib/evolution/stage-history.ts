/** Follows immutable explicit retry results without replacing a stage's original attempt. */

import { join } from "node:path";
import { evolutionDigest, isMissingEvolutionFile, readEvolutionJSON } from "./storage.ts";

export function evolutionStageRetryPath(root: string, previous: unknown): string {
	return join(`${root}.retries`, `${evolutionDigest(previous)}.json`);
}

export function evolutionStageAttemptPath(resultFile: string): string {
	return resultFile.replace(/\.json$/, ".attempt.json");
}

export function readEvolutionStage<T>(
	root: string,
	parse: (decoded: unknown, attemptId: string | null) => T,
): { record: T; resultFile: string; attemptId: string | null } | null {
	let resultFile = root;
	let attemptId: string | null = null;
	let latest: { record: T; resultFile: string; attemptId: string | null } | null = null;
	for (let depth = 0; depth < 64; depth++) {
		let decoded: unknown;
		try {
			decoded = readEvolutionJSON(resultFile);
		} catch (error) {
			if (isMissingEvolutionFile(error)) return latest;
			throw error;
		}
		const record = parse(decoded, attemptId);
		latest = { record, resultFile, attemptId };
		attemptId = evolutionDigest(record);
		resultFile = evolutionStageRetryPath(root, record);
	}
	throw new Error("Evolution stage retry history exceeds its traversal budget.");
}
