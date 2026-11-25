/** Defines source-bound V2 memories, Markdown skills, and immutable library revisions. */

import { type Static, Type } from "typebox";
import { evolutionFactScopeSchema, evolutionFactSourceSchema } from "../evolution/fact-store.ts";

export const text = Type.String({ pattern: "\\S" });
export const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const key = Type.String({ pattern: "^[a-z0-9][a-z0-9._-]*$", maxLength: 100 });
const evidenceRefs = Type.Array(text, { minItems: 1, uniqueItems: true });
const reference = Type.Object({ path: text, content: text }, { additionalProperties: false });
export const reviewedWorkflow = "review-select-check-v1" as const;
export const skillSteps = Type.Array(
	Type.Object(
		{
			condition: text,
			action: text,
			check: text,
			support: Type.Union([Type.Literal("observed"), Type.Literal("check-next-time")]),
			evidenceRefs,
		},
		{ additionalProperties: false },
	),
	{ minItems: 1 },
);

export const skillDecisionSchema = Type.Object(
	{
		classification: Type.Union([
			Type.Literal("new"),
			Type.Literal("same"),
			Type.Literal("different"),
			Type.Literal("uncertain"),
		]),
		candidates: Type.Array(Type.Object({ key, id: hash }, { additionalProperties: false }), { uniqueItems: true }),
		reason: text,
		changeSummary: text,
	},
	{ additionalProperties: false },
);

export const memoryBodySchema = Type.Object(
	{
		kind: Type.Literal("memory"),
		key,
		target: Type.Union([Type.Literal("memory"), Type.Literal("user")]),
		content: text,
	},
	{ additionalProperties: false },
);

export const skillBodySchema = Type.Object(
	{
		kind: Type.Literal("skill"),
		key: Type.String({ pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 64 }),
		title: text,
		whenToUse: text,
		procedure: text,
		steps: Type.Optional(skillSteps),
		pitfalls: text,
		verification: text,
		toolNames: Type.Array(text, { minItems: 1, uniqueItems: true }),
		requiredMemoryKeys: Type.Array(key, { uniqueItems: true }),
		references: Type.Array(reference),
		decision: skillDecisionSchema,
	},
	{ additionalProperties: false },
);

export const memoryDraftSchema = Type.Object(
	{ ...memoryBodySchema.properties, evidenceRefs },
	{ additionalProperties: false },
);
export const skillDraftSchema = Type.Object(
	{ ...skillBodySchema.properties, evidenceRefs },
	{ additionalProperties: false },
);
export const experienceBodySchema = Type.Union([memoryBodySchema, skillBodySchema]);
export type ExperienceBody = Static<typeof experienceBodySchema>;
export type MemoryBody = Static<typeof memoryBodySchema>;
export type SkillBody = Static<typeof skillBodySchema>;
export type ExperienceKind = ExperienceBody["kind"];
export type MemoryDraft = Static<typeof memoryDraftSchema>;
export type SkillDraft = Static<typeof skillDraftSchema>;
export type ExperienceDraft = MemoryDraft | SkillDraft;

const evidenceBase = {
	source: evolutionFactSourceSchema,
	sourceDigest: hash,
	entryId: text,
	quote: text,
};
export const evidenceSchema = Type.Union([
	Type.Object(
		{
			...evidenceBase,
			role: Type.Literal("user"),
			display: Type.Object({ kind: Type.Literal("raw"), text }),
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			...evidenceBase,
			role: Type.Literal("tool"),
			call: Type.Object(
				{
					entryId: text,
					id: text,
					name: text,
					arguments: Type.Record(Type.String(), Type.Unknown()),
				},
				{ additionalProperties: false },
			),
			isError: Type.Boolean(),
			display: Type.Object(
				{
					kind: Type.Union([Type.Literal("raw"), Type.Literal("stdout")]),
					text,
				},
				{ additionalProperties: false },
			),
		},
		{ additionalProperties: false },
	),
]);
export type StoredEvidence = Static<typeof evidenceSchema>;

export const experienceSchema = Type.Object(
	{
		version: Type.Literal(2),
		id: hash,
		scope: evolutionFactScopeSchema,
		createdAt: text,
		parentId: Type.Union([hash, Type.Null()]),
		status: Type.Literal("candidate"),
		effectiveness: Type.Literal("unmeasured"),
		body: experienceBodySchema,
		evidence: Type.Array(evidenceSchema, { minItems: 1 }),
	},
	{ additionalProperties: false },
);
export type Experience = Static<typeof experienceSchema>;

export const selectionSchema = Type.Object(
	{
		kind: Type.Union([Type.Literal("memory"), Type.Literal("skill")]),
		key,
		id: hash,
		enabled: Type.Boolean(),
		controlVersion: text,
	},
	{ additionalProperties: false },
);
export type Selection = Static<typeof selectionSchema>;
export const policyEventSchema = Type.Object(
	{
		version: Type.Literal(2),
		id: hash,
		parentId: hash,
		scope: evolutionFactScopeSchema,
		createdAt: text,
		action: Type.Union([
			Type.Literal("write"),
			Type.Literal("enable"),
			Type.Literal("select"),
			Type.Literal("rollback"),
			Type.Literal("auto_retire"),
		]),
		reason: text,
		targetEventId: Type.Union([hash, Type.Null()]),
		kind: selectionSchema.properties.kind,
		key,
		before: Type.Union([selectionSchema, Type.Null()]),
		after: Type.Union([selectionSchema, Type.Null()]),
	},
	{ additionalProperties: false },
);
export type PolicyEvent = Static<typeof policyEventSchema>;

export const experienceRetirementSchema = Type.Object(
	{
		skillUnretrievedTasks: Type.Integer({ minimum: 1 }),
		skillUnusedRetrievals: Type.Integer({ minimum: 1 }),
		memoryUnretrievedTasks: Type.Integer({ minimum: 1 }),
	},
	{ additionalProperties: false },
);
export type ExperienceRetirement = Static<typeof experienceRetirementSchema>;
export const experienceRetirement: ExperienceRetirement = {
	skillUnretrievedTasks: 20,
	skillUnusedRetrievals: 10,
	memoryUnretrievedTasks: 50,
};

export const reviewBudget = {
	maxRequests: 16,
	maxOutputTokens: 4096,
	timeoutMs: 300_000,
	maxProviderRetries: 0,
} as const;

export const recallBudget = {
	memoryItems: 20,
	catalogItems: 10,
	memoryChars: 6000,
	catalogChars: 4000,
	readChars: 24_000,
} as const;
export type RecallBudget = {
	memoryItems: number;
	catalogItems: number;
	memoryChars: number;
	catalogChars: number;
	readChars: number;
};
export const hermesReference = "40d1e95f37e409f9f618f32c170661c66b86a4f4";
