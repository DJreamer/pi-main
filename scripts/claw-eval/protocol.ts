// Defines the allowlisted Claw-Eval/Pi wire protocol and evidence manifests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { hybridSettingsSchema } from "../../.pi/lib/evolution-v2/embedding-types.ts";
import { readSchemas } from "../../.pi/lib/evolution-v2/recall.ts";
import { reviewedWorkflow } from "../../.pi/lib/evolution-v2/types.ts";

const text = Type.String({ minLength: 1 });
const toolInputSchema = Type.Object({ type: Type.Literal("object") }, { additionalProperties: true });

export const startSchema = Type.Object(
	{
		type: Type.Literal("start"),
		mode: Type.Union([Type.Literal("learn"), Type.Literal("A"), Type.Literal("B"), Type.Literal("C")]),
		engine: Type.Optional(Type.Literal("hermes-v2")),
		workflow: Type.Optional(Type.Literal(reviewedWorkflow)),
		retrieval: Type.Optional(hybridSettingsSchema),
		projectRoot: text,
		runDir: text,
		serviceId: text,
		modelId: text,
		prompt: text,
		systemPrompt: text,
		tools: Type.Array(
			Type.Object({
				name: text,
				description: Type.String(),
				input_schema: toolInputSchema,
			}),
		),
		maxTurns: Type.Integer({ minimum: 1, maximum: 30 }),
		maxOutputTokens: Type.Integer({ minimum: 1, maximum: 4096 }),
		maxTotalOutputTokens: Type.Integer({ minimum: 1 }),
		maxInputBytes: Type.Integer({ minimum: 1 }),
		timeoutMs: Type.Integer({ minimum: 1 }),
		history: Type.Optional(Type.String()),
		dialogueRounds: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
	},
	{ additionalProperties: false },
);
export type Start = Static<typeof startSchema>;

/** Includes V2 readers in the SDK registration allowlist, identically for learning and A/B/C. */
export function bridgeToolNames(start: Pick<Start, "engine" | "tools">): string[] {
	const names = start.tools.map((tool) => tool.name);
	return start.engine === "hermes-v2" ? [...names, ...Object.keys(readSchemas)] : names;
}

/** Rejects missing, extra or duplicate provider tool declarations before a paid request is reserved or sent. */
export function assertBridgeToolNames(payload: unknown, expected: readonly string[]): void {
	// Provider serialization boundary: the SDK's advertised metadata does not prove what reached the wire.
	assert.ok(
		Check(
			Type.Object({
				tools: Type.Optional(Type.Array(Type.Object({ function: Type.Object({ name: text }) }))),
			}),
			payload,
		),
		"Invalid Pi provider tool declarations.",
	);
	assert.deepEqual(
		(payload.tools ?? []).map((tool) => tool.function.name).sort(),
		[...expected].sort(),
		"Pi provider tool declarations differ from the preregistered allowlist.",
	);
}

export const budgetReplySchema = Type.Object(
	{ type: Type.Literal("budget_reply"), id: text, allowed: Type.Boolean() },
	{ additionalProperties: false },
);

export const toolReplySchema = Type.Object(
	{
		type: Type.Literal("tool_result"),
		id: text,
		content: Type.Array(Type.Object({ type: Type.Literal("text"), text: Type.String() })),
		isError: Type.Boolean(),
	},
	{ additionalProperties: false },
);

/** Fingerprints every file, including original native sources, without moving provenance. */
export function fileManifest(root: string): Record<string, string> {
	const manifest: Record<string, string> = {};
	function visit(directory: string): void {
		for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			const path = join(directory, entry.name);
			if (entry.isSymbolicLink()) throw new Error("Evidence manifests do not follow symbolic links.");
			if (entry.isDirectory()) visit(path);
			else
				manifest[relative(root, path).replaceAll("\\", "/")] = createHash("sha256")
					.update(readFileSync(path))
					.digest("hex");
		}
	}
	visit(root);
	return manifest;
}
