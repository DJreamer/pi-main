/** Reads a stored candidate in a fresh Node process for the persistence test. */

import { readReflectionCandidate } from "../../../examples/sdk/run-reflection-store.ts";

const filePath = process.argv[2];
// The candidate path is required CLI input.
if (!filePath) throw new Error("Pass a candidate file path.");
process.stdout.write(JSON.stringify(readReflectionCandidate(filePath)));
