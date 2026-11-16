/** Publishes complete immutable JSON documents and computes stable content identities. */

import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function evolutionDigest(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function readEvolutionJSON(path: string): unknown {
	return JSON.parse(readFileSync(path, "utf8"));
}

export function publishEvolutionJSON(path: string, value: unknown): boolean {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
		try {
			linkSync(temporary, path);
			return true;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
			throw error;
		}
	} finally {
		rmSync(temporary, { force: true });
	}
}

export function isMissingEvolutionFile(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}
