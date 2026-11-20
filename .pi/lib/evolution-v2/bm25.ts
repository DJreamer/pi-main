/** Scores scoped experience summaries with frequency-preserving BM25 and inspectable corpus statistics. */
import { type Static, Type } from "typebox";
import type { Experience } from "./types.ts";

export const bm25SettingsSchema = Type.Object(
	{
		algorithm: Type.Literal("bm25"),
		version: Type.Literal(1),
		analyzer: Type.Literal("pi-terms-v2"),
		fields: Type.Literal("summary-v1"),
		idf: Type.Literal("log1p"),
		k1: Type.Number({ minimum: 0 }),
		b: Type.Number({ minimum: 0, maximum: 1 }),
	},
	{ additionalProperties: false },
);
export type Bm25Settings = Static<typeof bm25SettingsSchema>;
export interface Bm25Explanation {
	documentCount: number;
	averageDocumentLength: number;
	documentLength: number;
	matches: { term: string; frequency: number; documentFrequency: number; idf: number; contribution: number }[];
}
export interface Bm25Hit {
	id: string;
	score: number;
	explanation: Bm25Explanation;
}

/** Returns the fixed default algorithm contract without an external search server or model request. */
export function defaultBm25Settings(): Bm25Settings {
	return {
		algorithm: "bm25",
		version: 1,
		analyzer: "pi-terms-v2",
		fields: "summary-v1",
		idf: "log1p",
		k1: 1.2,
		b: 0.75,
	};
}

/** Keeps the original keyword fields; skill procedure and references remain available to the vector branch. */
export function experienceKeywordText(record: Experience): string {
	const body = record.body;
	return body.kind === "memory" ? `${body.key}\n${body.content}` : `${body.key}\n${body.title}\n${body.whenToUse}`;
}

/** Normalizes case and counts all segments except whitespace/punctuation-only pieces, without vocabulary filters. */
export function bm25TermCounts(
	text: string,
	segmenter: Intl.Segmenter,
): { frequencies: Map<string, number>; length: number } {
	const normalized = text.normalize("NFKC").toLowerCase();
	const frequencies = new Map<string, number>();
	let length = 0;
	for (const part of segmenter.segment(normalized)) {
		if (/^[\s\p{P}]+$/u.test(part.segment)) continue;
		frequencies.set(part.segment, (frequencies.get(part.segment) ?? 0) + 1);
		length++;
	}
	return { frequencies, length };
}

/** Uses only the supplied eligible corpus; repeated query terms contribute once and all zero scores remain visible. */
export function rankBm25Records(query: string, records: Experience[], settings: Bm25Settings): Bm25Hit[] {
	if (records.length === 0) return [];
	const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
	const queryTerms = [...bm25TermCounts(query, segmenter).frequencies.keys()];
	const documents = records.map((record) => ({
		record,
		analysis: bm25TermCounts(experienceKeywordText(record), segmenter),
	}));
	const averageDocumentLength =
		documents.reduce((sum, document) => sum + document.analysis.length, 0) / documents.length;
	const documentFrequency = new Map<string, number>();
	for (const document of documents) {
		for (const term of queryTerms) {
			if (document.analysis.frequencies.has(term))
				documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
		}
	}
	const scored = documents.map(({ record, analysis }) => {
		const explanation: Bm25Explanation = {
			documentCount: documents.length,
			averageDocumentLength,
			documentLength: analysis.length,
			matches: [],
		};
		let score = 0;
		for (const term of queryTerms) {
			const frequency = analysis.frequencies.get(term) ?? 0;
			if (frequency === 0) continue;
			const df = documentFrequency.get(term)!;
			const idf = Math.log1p((documents.length - df + 0.5) / (df + 0.5));
			const normalizer = settings.k1 * (1 - settings.b + (settings.b * analysis.length) / averageDocumentLength);
			const contribution = (idf * frequency * (settings.k1 + 1)) / (frequency + normalizer);
			score += contribution;
			explanation.matches.push({ term, frequency, documentFrequency: df, idf, contribution });
		}
		return { record, score, explanation };
	});
	scored.sort(
		(a, b) =>
			b.score - a.score ||
			b.record.createdAt.localeCompare(a.record.createdAt) ||
			a.record.id.localeCompare(b.record.id),
	);
	return scored.map(({ record, score, explanation }) => ({ id: record.id, score, explanation }));
}
