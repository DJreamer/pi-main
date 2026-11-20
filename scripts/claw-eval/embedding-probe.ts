// Checks one real native Qwen request using the production client and Python's campaign budget controller.
import assert from "node:assert/strict";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { createEmbeddingRuntime } from "../../.pi/lib/evolution-v2/embedding-client.ts";
import { hybridSettingsSchema } from "../../.pi/lib/evolution-v2/embedding-types.ts";
import { budgetReplySchema } from "./protocol.ts";

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = input[Symbol.asyncIterator]();
const send = (event: unknown) => process.stdout.write(`${JSON.stringify(event)}\n`);
try {
	const first = await lines.next();
	assert.ok(!first.done);
	const decoded: unknown = JSON.parse(first.value);
	assert.ok(Check(Type.Object({ runDir: Type.String(), retrieval: hybridSettingsSchema }), decoded));
	const runtime = createEmbeddingRuntime({
		settings: decoded.retrieval,
		journalRoot: join(decoded.runDir, "unused-index-jobs"),
		runDir: decoded.runDir,
		hooks: {
			reserve: async (reservation) => {
				send({ type: "embedding_budget_request", id: reservation.attemptId, reservation });
				const replyLine = await lines.next();
				assert.ok(!replyLine.done);
				const reply: unknown = JSON.parse(replyLine.value);
				assert.ok(Check(budgetReplySchema, reply) && reply.id === reservation.attemptId);
				return reply.allowed;
			},
			settle: async (attempt) => {
				send({ type: "embedding_budget_usage", id: attempt.attemptId, attempt });
			},
		},
	});
	const value = await runtime.embedText("Pi embedding wiring check.", "embedding_query", AbortSignal.timeout(30000));
	assert.equal(value.cached, false, "A real wiring probe must have one actual fresh request.");
	send({
		type: "result",
		passed: true,
		profileHash: runtime.profileHash,
		attemptId: value.attemptId,
		dimension: value.vector.length,
		usage: value.usage,
	});
} catch (error) {
	send({ type: "fatal", reason: error instanceof Error ? error.message : String(error) });
	process.exitCode = 1;
} finally {
	input.close();
}
