// Revalidates frozen V2 revisions with the native JS source/Markdown rules; never creates a model runtime.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { evolutionFactScopeSchema } from "../../.pi/lib/evolution/fact-store.ts";
import { evolutionDigest } from "../../.pi/lib/evolution/storage.ts";
import { hybridSettingsSchema } from "../../.pi/lib/evolution-v2/embedding-types.ts";
import { captureLibrary, readExperience, scopeDirectory } from "../../.pi/lib/evolution-v2/store.ts";
import { reviewedWorkflow } from "../../.pi/lib/evolution-v2/types.ts";
import { readVectorIndex } from "../../.pi/lib/evolution-v2/vector-index.ts";
import { fileManifest } from "./protocol.ts";

const manifestPath = process.argv[2];
assert.ok(manifestPath, "Pass the frozen snapshot manifest.");
const decoded: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
assert.ok(Check(Type.Object({ scope: evolutionFactScopeSchema, sourceRoot: Type.String() }), decoded));
const project = realpathSync.native(dirname(dirname(manifestPath)));
assert.equal(realpathSync.native(decoded.scope.projectRoot), project);
const sourceRoot = realpathSync.native(decoded.sourceRoot);
const rootMemory = join(project, ".pi", "evolution-v2");
const proofMap = Type.Record(Type.String(), Type.String({ pattern: "^[a-f0-9]{64}$" }));
const reviewed = Check(
	Type.Object({
		workflow: Type.Literal(reviewedWorkflow),
		memory: proofMap,
		sources: proofMap,
		nativeSession: Type.String(),
	}),
	decoded,
);
if ("workflow" in decoded) assert.ok(reviewed, "Incomplete reviewed freeze manifest.");
if (reviewed) {
	assert.deepEqual(fileManifest(rootMemory), decoded.memory);
	assert.deepEqual(fileManifest(sourceRoot), decoded.sources);
	const native = relative(sourceRoot, realpathSync.native(decoded.nativeSession)).replaceAll("\\", "/");
	assert.ok(Object.hasOwn(decoded.sources, native), "The original native Pi session must be in the frozen sources.");
}
const library = captureLibrary(decoded.scope);
assert.deepEqual(library.issues, []);
let vectorIndex: { id: string; documents: number } | null = null;
if (Check(Type.Object({ retrieval: hybridSettingsSchema }), decoded)) {
	const index = readVectorIndex(library, decoded.retrieval);
	if (reviewed) {
		const scopePath = relative(rootMemory, scopeDirectory(decoded.scope)).replaceAll("\\", "/");
		assert.ok(
			Object.hasOwn(
				decoded.memory,
				`${scopePath}/indexes/snapshots/${index.retrievalHash}/${index.libraryHead}.json`,
			),
		);
		for (const doc of index.documents)
			for (const chunk of doc.chunks) {
				const key = evolutionDigest([chunk.start, chunk.end, chunk.textHash]);
				const name = `${scopePath}/indexes/chunks/${index.embeddingProfileHash}/${doc.id}-${key}.json`;
				assert.ok(Object.hasOwn(decoded.memory, name));
				const payload = { version: 1, revisionId: doc.id, profileHash: index.embeddingProfileHash, chunk };
				const actual: unknown = JSON.parse(readFileSync(join(rootMemory, name), "utf8"));
				assert.deepEqual(actual, { ...payload, id: evolutionDigest(payload) });
			}
	}
	vectorIndex = { id: index.id, documents: index.documents.length };
}
let revisions = 0;
let references = 0;
const nativeSources = new Set<string>();
const root = join(scopeDirectory(decoded.scope), "revisions");
if (existsSync(root)) {
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		assert.ok(!entry.isSymbolicLink());
		if (!entry.isDirectory()) continue;
		const record = readExperience(decoded.scope, entry.name);
		if (reviewed) {
			const revision = relative(rootMemory, join(root, entry.name)).replaceAll("\\", "/");
			for (const name of [
				"record.json",
				...(record.body.kind === "memory"
					? ["memory.md"]
					: ["SKILL.md", ...record.body.references.map((ref) => ref.path)]),
			])
				assert.ok(Object.hasOwn(decoded.memory, `${revision}/${name}`), "Frozen manifest omitted a revision file.");
		}
		for (const proof of record.evidence) {
			const native = realpathSync.native(proof.source.sessionFile);
			const path = relative(sourceRoot, native);
			assert.ok(
				!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`),
				"Fresh V2 evidence must originate in the retained single learning attempt.",
			);
			nativeSources.add(native);
			if (reviewed)
				assert.ok(Object.hasOwn(decoded.sources, path.replaceAll("\\", "/")), "Unmanifested native source.");
			references++;
		}
		revisions++;
	}
}
process.stdout.write(
	`${JSON.stringify({
		passed: true,
		head: library.head,
		selected: library.items.length,
		revisions,
		references,
		nativeSourceFiles: nativeSources.size,
		vectorIndex,
	})}\n`,
);
