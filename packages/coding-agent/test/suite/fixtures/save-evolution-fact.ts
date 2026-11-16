/** Saves a fact in a separate process to exercise atomic publication without provider requests. */

import { readFileSync } from "node:fs";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { saveEvolutionFact } from "../../../../../.pi/lib/evolution/fact-store.ts";

const inputSchema = Type.Object({
	scope: Type.Object({
		projectRoot: Type.String(),
		providerId: Type.String(),
		serviceId: Type.String(),
		interfaceVersion: Type.String(),
	}),
	source: Type.Object({
		sessionId: Type.String(),
		sessionFile: Type.String(),
		beforeRunEntryId: Type.Union([Type.String(), Type.Null()]),
		sourceSummaryEntryId: Type.String(),
	}),
	fact: Type.Unknown(),
});
const input: unknown = JSON.parse(readFileSync(process.argv[2], "utf8"));
// Process input boundary: the test transfers host-owned identifiers through a JSON file.
if (!Check(inputSchema, input)) throw new Error("Invalid child-process input.");
console.log(JSON.stringify(saveEvolutionFact(input.scope, input.fact, input.source)));
