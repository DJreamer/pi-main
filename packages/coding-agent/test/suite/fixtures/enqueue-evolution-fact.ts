/** Claims one native source in an independent process and counts actual faux extraction requests. */

import { readFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { EvolutionFactQueue } from "../../../../../.pi/lib/evolution/fact-queue.ts";
import { evolutionFactScopeSchema, evolutionFactSourceSchema } from "../../../../../.pi/lib/evolution/fact-store.ts";

const inputSchema = Type.Object({ scope: evolutionFactScopeSchema, source: evolutionFactSourceSchema });
const input: unknown = JSON.parse(readFileSync(process.argv[2], "utf8"));
if (!Check(inputSchema, input)) throw new Error("Invalid queue process input.");
const faux = fauxProvider();
const modelRuntime = await ModelRuntime.create({
	credentials: new InMemoryCredentialStore(),
	modelsPath: null,
	allowModelNetwork: false,
	refreshOnCreate: false,
});
modelRuntime.registerNativeProvider(faux.provider);
await modelRuntime.refresh({ providers: [faux.provider.id], allowNetwork: false });
faux.setResponses([fauxAssistantMessage('{"status":"none","reason":"No reusable fact."}')]);
const errors: string[] = [];
const queue = new EvolutionFactQueue((failure) => errors.push(failure.reason));
try {
	const result = queue.enqueue({ ...input, modelRuntime, model: faux.getModel() });
	await queue.waitForIdle();
	if (errors.length > 0) throw new Error(errors.join("\n"));
	console.log(JSON.stringify({ status: result.status, calls: faux.state.callCount }));
} finally {
	await queue.close();
}
