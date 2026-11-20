/** Builds and reads immutable, complete vector indexes tied to scoped native experience revisions. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { evolutionFactScopeSchema } from "../evolution/fact-store.ts";
import { evolutionDigest, publishEvolutionJSON, readEvolutionJSON } from "../evolution/storage.ts";
import { embeddingProfileHash } from "./embedding-client.ts";
import type { EmbeddingRuntime, HybridSettings } from "./embedding-types.ts";
import { type LibrarySnapshot, readSnapshotExperience, scopeDirectory } from "./store.ts";
import type { Experience } from "./types.ts";

const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const chunkSchema = Type.Object(
	{
		start: Type.Integer({ minimum: 0 }),
		end: Type.Integer({ minimum: 1 }),
		bytes: Type.Integer({ minimum: 1 }),
		textHash: hash,
		vector: Type.Array(Type.Number()),
		attemptId: Type.String(),
	},
	{ additionalProperties: false },
);
const indexSchema = Type.Object(
	{
		version: Type.Literal(1),
		id: hash,
		scope: evolutionFactScopeSchema,
		libraryHead: hash,
		retrievalHash: hash,
		embeddingProfileHash: hash,
		dimension: Type.Integer({ minimum: 1 }),
		documents: Type.Array(
			Type.Object({ id: hash, textHash: hash, chunks: Type.Array(chunkSchema) }, { additionalProperties: false }),
		),
	},
	{ additionalProperties: false },
);
const storedChunkSchema = Type.Object(
	{
		version: Type.Literal(1),
		id: hash,
		revisionId: hash,
		profileHash: hash,
		chunk: chunkSchema,
	},
	{ additionalProperties: false },
);
export type VectorIndexSnapshot = Static<typeof indexSchema>;
export type VectorChunk = Static<typeof chunkSchema>;
export interface TextChunk {
	start: number;
	end: number;
	bytes: number;
	text: string;
	textHash: string;
}
export interface PrepareIndexOptions {
	snapshot: LibrarySnapshot;
	settings: HybridSettings;
	runtime: EmbeddingRuntime;
	signal: AbortSignal;
}

/** Makes retrieval configuration identity stable even when a JSON producer changes property order. */
export function retrievalSettingsHash(settings: HybridSettings): string {
	return evolutionDigest([
		settings.lexical.algorithm,
		settings.lexical.version,
		settings.lexical.analyzer,
		settings.lexical.fields,
		settings.lexical.idf,
		settings.lexical.k1,
		settings.lexical.b,
		embeddingProfileHash(settings),
		settings.profile.apiKeyEnv,
		settings.rankWindow,
		settings.rankConstant,
		settings.indexMaxRequests,
		settings.queryMaxRequests,
		settings.indexTimeoutMs,
		settings.requestTimeoutMs,
		settings.maxEstimatedUsd,
		settings.pricing.currency,
		settings.pricing.inputPerMillionCny,
		settings.pricing.priceDate,
		settings.pricing.priceSource,
		settings.pricing.usdPerCny,
		settings.pricing.conversionBasis,
	]);
}

/** Uses only source-checked experience bodies, never raw grading material or native response dumps. */
export function experienceIndexText(record: Experience): string {
	const body = record.body;
	return body.kind === "memory"
		? `${body.key}\n${body.target}\n${body.content}`
		: [
				body.key,
				body.title,
				body.whenToUse,
				body.procedure,
				...(body.steps ?? []).flatMap((step) => [step.condition, step.action, step.check, step.support]),
				body.pitfalls,
				body.verification,
				body.toolNames.join("\n"),
				body.requiredMemoryKeys.join("\n"),
				...body.references.flatMap((reference) => [reference.path, reference.content]),
			].join("\n");
}

/** Covers the whole text with non-overlapping UTF-8-bounded chunks, preserving Unicode characters and final content. */
export function chunkIndexText(text: string, maxBytes: number): TextChunk[] {
	if (!Number.isInteger(maxBytes) || maxBytes < 4)
		throw new Error("Unicode chunk budget must be an integer of at least four bytes.");
	const chunks: TextChunk[] = [];
	let start = 0;
	let position = 0;
	let bytes = 0;
	for (const character of text) {
		const size = Buffer.byteLength(character, "utf8");
		if (bytes + size > maxBytes) {
			const part = text.slice(start, position);
			chunks.push({
				start,
				end: position,
				bytes,
				text: part,
				textHash: evolutionDigest(part),
			});
			start = position;
			bytes = 0;
		}
		bytes += size;
		position += character.length;
	}
	if (position > start) {
		const part = text.slice(start, position);
		chunks.push({
			start,
			end: position,
			bytes,
			text: part,
			textHash: evolutionDigest(part),
		});
	}
	return chunks;
}

/** Prepares only a learning snapshot; incomplete operations never publish a usable manifest. */
export async function prepareVectorIndex(options: PrepareIndexOptions): Promise<VectorIndexSnapshot> {
	const { snapshot, settings, runtime } = options;
	const signal = AbortSignal.any([options.signal, AbortSignal.timeout(settings.indexTimeoutMs)]);
	signal.throwIfAborted();
	const path = indexPath(snapshot, settings);
	if (existsSync(path)) return readVectorIndex(snapshot, settings);
	if (snapshot.issues.length) throw new Error("Cannot index unavailable native experience sources.");
	const profileHash = embeddingProfileHash(settings);
	if (runtime.profileHash !== profileHash) throw new Error("Embedding runtime differs from the selected profile.");
	const documents: VectorIndexSnapshot["documents"] = [];
	for (const item of snapshot.items.filter((candidate) => candidate.selection.enabled)) {
		signal.throwIfAborted();
		const record = readSnapshotExperience(snapshot, item.record.id);
		const text = experienceIndexText(record);
		const chunks: VectorChunk[] = [];
		for (const part of chunkIndexText(text, settings.profile.chunkBytes)) {
			signal.throwIfAborted();
			const chunkPath = join(
				scopeDirectory(snapshot.scope),
				"indexes",
				"chunks",
				profileHash,
				`${record.id}-${evolutionDigest([part.start, part.end, part.textHash])}.json`,
			);
			let chunk: VectorChunk;
			if (existsSync(chunkPath)) {
				const decoded = readEvolutionJSON(chunkPath);
				if (!Check(storedChunkSchema, decoded)) throw new Error("Invalid vector chunk at the disk boundary.");
				const { id, ...payload } = decoded;
				if (
					id !== evolutionDigest(payload) ||
					decoded.revisionId !== record.id ||
					decoded.profileHash !== profileHash
				)
					throw new Error("Vector chunk revision or profile changed.");
				chunk = decoded.chunk;
			} else {
				const value = await runtime.embedText(part.text, "embedding_index", signal);
				chunk = {
					start: part.start,
					end: part.end,
					bytes: part.bytes,
					textHash: part.textHash,
					vector: value.vector,
					attemptId: value.attemptId,
				};
				const payload = {
					version: 1 as const,
					revisionId: record.id,
					profileHash,
					chunk,
				};
				publishEvolutionJSON(chunkPath, {
					...payload,
					id: evolutionDigest(payload),
				});
			}
			validateChunk(chunk, part, settings.profile.dimension);
			chunks.push(chunk);
		}
		documents.push({ id: record.id, textHash: evolutionDigest(text), chunks });
	}
	signal.throwIfAborted();
	// A source or operator can change while the paid request is in flight; the completed prefix remains evidence only.
	for (const item of snapshot.items.filter((candidate) => candidate.selection.enabled))
		readSnapshotExperience(snapshot, item.record.id);
	const payload = {
		version: 1 as const,
		scope: snapshot.scope,
		libraryHead: snapshot.head,
		retrievalHash: retrievalSettingsHash(settings),
		embeddingProfileHash: profileHash,
		dimension: settings.profile.dimension,
		documents,
	};
	publishEvolutionJSON(path, { ...payload, id: evolutionDigest(payload) });
	return readVectorIndex(snapshot, settings);
}

/** Reads a complete pinned index without creating files or calling a provider, including on missing data. */
export function readVectorIndex(snapshot: LibrarySnapshot, settings: HybridSettings): VectorIndexSnapshot {
	const decoded = readEvolutionJSON(indexPath(snapshot, settings));
	if (!Check(indexSchema, decoded)) throw new Error("Invalid vector index at the disk boundary.");
	const { id, ...payload } = decoded;
	if (
		id !== evolutionDigest(payload) ||
		decoded.libraryHead !== snapshot.head ||
		decoded.retrievalHash !== retrievalSettingsHash(settings) ||
		decoded.embeddingProfileHash !== embeddingProfileHash(settings) ||
		decoded.dimension !== settings.profile.dimension ||
		evolutionDigest(decoded.scope) !== evolutionDigest(snapshot.scope)
	)
		throw new Error("Vector index scope, version or retrieval configuration changed.");
	const records = snapshot.items.filter((item) => item.selection.enabled);
	if (
		decoded.documents.length !== records.length ||
		new Set(decoded.documents.map((doc) => doc.id)).size !== records.length
	)
		throw new Error("Vector index does not cover the complete enabled snapshot.");
	for (const item of records) {
		const record = readSnapshotExperience(snapshot, item.record.id);
		const document = decoded.documents.find((doc) => doc.id === record.id);
		const text = experienceIndexText(record);
		const parts = chunkIndexText(text, settings.profile.chunkBytes);
		if (!document || document.textHash !== evolutionDigest(text) || document.chunks.length !== parts.length)
			throw new Error("Vector index body or chunk coverage changed.");
		for (let i = 0; i < parts.length; i++) validateChunk(document.chunks[i], parts[i], decoded.dimension);
	}
	return decoded;
}

function indexPath(snapshot: LibrarySnapshot, settings: HybridSettings): string {
	return join(
		scopeDirectory(snapshot.scope),
		"indexes",
		"snapshots",
		retrievalSettingsHash(settings),
		`${snapshot.head}.json`,
	);
}

function validateChunk(chunk: VectorChunk, part: TextChunk, dimension: number): void {
	// Persisted numeric/content policy: shape validation alone cannot establish source coverage or a unit vector.
	if (
		chunk.start !== part.start ||
		chunk.end !== part.end ||
		chunk.bytes !== part.bytes ||
		chunk.textHash !== part.textHash ||
		chunk.vector.length !== dimension ||
		Math.abs(Math.hypot(...chunk.vector) - 1) > 1e-6 ||
		!chunk.vector.every(Number.isFinite)
	)
		throw new Error("Vector chunk has invalid source coverage or normalized values.");
}
