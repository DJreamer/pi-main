/** Defines the notification published only after a native run summary has been appended. */

import { type Static, Type } from "typebox";
import { evolutionFactSourceSchema } from "./fact-store.ts";

export const evolutionRunRecordedChannel = "evolution:run-recorded";

export const evolutionRunRecordedSchema = Type.Object(
	{
		source: evolutionFactSourceSchema,
		aborted: Type.Boolean(),
		toolCallCount: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);

export type EvolutionRunRecorded = Static<typeof evolutionRunRecordedSchema>;
