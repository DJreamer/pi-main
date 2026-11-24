/** Assigns short evidence labels to native calls/results while retaining their original bytes and branch boundaries. */

import { isDeepStrictEqual } from "node:util";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { EvolutionFactScope, EvolutionFactSource } from "../evolution/fact-store.ts";
import { readEvolutionFactRun } from "../evolution/fact-store.ts";
import { hasExplicitEvolutionPreference } from "../evolution/memory-store.ts";
import { evolutionDigest } from "../evolution/storage.ts";
import { containsUnsafeExperienceText } from "./security-policy.ts";
import type { ExperienceBody, StoredEvidence } from "./types.ts";

export interface EvidenceCatalog {
	scope: EvolutionFactScope;
	source: EvolutionFactSource;
	sourceDigest: string;
	entries: { label: string; evidence: StoredEvidence }[];
	trajectory: unknown[];
	usedSkills: { key: string; id: string }[];
}

/** Builds labels only for original user messages and matching, non-evolution native tool calls. */
export function buildEvidenceCatalog(scope: EvolutionFactScope, source: EvolutionFactSource): EvidenceCatalog {
	const run = readEvolutionFactRun(scope, source);
	const entries: EvidenceCatalog["entries"] = [];
	const trajectory: unknown[] = [];
	const usedSkills: EvidenceCatalog["usedSkills"] = [];
	for (const entry of run.entries) {
		if (
			entry.type === "custom" &&
			(entry.customType === "evolution-v2-read" || entry.customType === "evolution-v2-task-host-read")
		) {
			// Session metadata is untrusted disk input; it is a hint for discovery, never evidence.
			const data: unknown = entry.data;
			if (
				data !== null &&
				typeof data === "object" &&
				"skill" in data &&
				data.skill !== null &&
				typeof data.skill === "object" &&
				"key" in data.skill &&
				typeof data.skill.key === "string" &&
				"id" in data.skill &&
				typeof data.skill.id === "string" &&
				/^[a-f0-9]{64}$/.test(data.skill.id)
			)
				usedSkills.push({ key: data.skill.key, id: data.skill.id });
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") {
			const quote =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n");
			if (!quote.trim()) continue;
			const evidence: StoredEvidence = {
				source: run.source,
				sourceDigest: run.sourceDigest,
				entryId: entry.id,
				role: "user",
				quote,
				display: { kind: "raw", text: quote },
			};
			const label = `E${entries.length + 1}`;
			entries.push({ label, evidence });
			trajectory.push({ label, role: "user", text: quote });
		} else if (message.role === "assistant") {
			trajectory.push({
				role: "assistant",
				content: message.content.filter(
					(part) => part.type === "text" || (part.type === "toolCall" && !part.name.startsWith("evolution_")),
				),
			});
		} else if (message.role === "toolResult" && !message.toolName.startsWith("evolution_")) {
			const calls = run.entries.flatMap((candidate) =>
				candidate.type === "message" && candidate.message.role === "assistant"
					? candidate.message.content
							.filter((part): part is ToolCall => part.type === "toolCall" && part.id === message.toolCallId)
							.map((call) => ({ entryId: candidate.id, call }))
					: [],
			);
			const called = calls[0];
			if (
				calls.length !== 1 ||
				called.call.name !== message.toolName ||
				run.entries.findIndex((item) => item.id === called.entryId) >= run.entries.indexOf(entry)
			)
				throw new Error("Evidence requires one matching preceding native tool call.");
			const quote = message.content
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			if (!quote.trim()) continue;
			let display: { kind: "raw" | "stdout"; text: string } = {
				kind: "raw",
				text: quote,
			};
			try {
				const decoded: unknown = JSON.parse(quote);
				// Tool-result JSON boundary: only the explicitly named stdout field is decoded.
				if (
					decoded !== null &&
					typeof decoded === "object" &&
					"stdout" in decoded &&
					typeof decoded.stdout === "string" &&
					decoded.stdout.trim()
				)
					display = { kind: "stdout", text: decoded.stdout };
			} catch {
				/* Plain text is already the native display. */
			}
			const evidence: StoredEvidence = {
				source: run.source,
				sourceDigest: run.sourceDigest,
				entryId: entry.id,
				role: "tool",
				quote,
				call: {
					entryId: called.entryId,
					id: called.call.id,
					name: called.call.name,
					arguments: called.call.arguments,
				},
				isError: message.isError,
				display,
			};
			const label = `E${entries.length + 1}`;
			entries.push({ label, evidence });
			trajectory.push({
				label,
				role: "toolResult",
				call: evidence.call,
				isError: evidence.isError,
				projection: display.kind,
				text: display.text,
				...(display.kind === "stdout" ? { raw: quote } : {}),
			});
		}
	}
	return {
		scope: run.scope,
		source: run.source,
		sourceDigest: run.sourceDigest,
		entries,
		trajectory,
		usedSkills,
	};
}

/** Resolves model-supplied labels without asking the model to reconstruct quotes or native IDs. */
export function resolveEvidence(catalog: EvidenceCatalog, labels: string[]): StoredEvidence[] {
	return labels.map((label) => {
		const found = catalog.entries.find((entry) => entry.label === label);
		if (!found) throw new Error(`Unknown evidence label: ${label}`);
		return found.evidence;
	});
}

/** Rechecks every persisted reference against the exact original native branch, including decoded displays. */
export function verifyEvidence(scope: EvolutionFactScope, evidence: StoredEvidence[]): void {
	const catalogs = new Map<string, EvidenceCatalog>();
	for (const proof of evidence) {
		const key = evolutionDigest(proof.source);
		let catalog = catalogs.get(key);
		if (!catalog) {
			catalog = buildEvidenceCatalog(scope, proof.source);
			catalogs.set(key, catalog);
		}
		if (catalog.sourceDigest !== proof.sourceDigest) throw new Error("The native evidence source changed.");
		if (!catalog.entries.some((entry) => isDeepStrictEqual(entry.evidence, proof)))
			throw new Error("Evidence must retain its native role, call, quote, and projection.");
	}
}

/** Checks minimum source eligibility; these checks do not prove the model's interpretation or effectiveness. */
export function verifyBodyEvidence(body: ExperienceBody, evidence: StoredEvidence[]): void {
	if (
		body.kind === "memory" &&
		body.target === "user" &&
		!evidence.some((proof) => proof.role === "user" && hasExplicitEvolutionPreference(proof.quote))
	)
		throw new Error("A user memory requires an explicit preference in a native user message.");
	if (body.kind === "skill") {
		const proofs = new Map(evidence.map((proof) => [evolutionDigest(proof), proof]));
		for (const step of body.steps ?? []) {
			if (!step.evidenceRefs.every((id) => proofs.has(id)))
				throw new Error("Each reviewed step must point to source-bound evidence in this revision.");
			if (
				step.support === "observed" &&
				!step.evidenceRefs.some((id) => {
					const proof = proofs.get(id);
					return proof?.role === "tool" && !proof.isError;
				})
			)
				throw new Error(
					"An observed action needs a successful tool result for that step. Mark an unverified condition check-next-time.",
				);
		}
		const tools = new Set(evidence.flatMap((proof) => (proof.role === "tool" ? [proof.call.name] : [])));
		if (body.toolNames.some((name) => !tools.has(name)))
			throw new Error("A skill cannot introduce a tool absent from its native evidence.");
		if (!evidence.some((proof) => proof.role === "tool" && !proof.isError))
			throw new Error("A skill requires at least one successful native tool result.");
		const paths = new Set<string>();
		for (const reference of body.references) {
			if (
				!/^references\/[a-zA-Z0-9._/-]+\.md$/.test(reference.path) ||
				reference.path.split("/").some((part) => part === "." || part === ".." || !part) ||
				paths.has(reference.path)
			)
				throw new Error("Expected unique safe references/*.md paths.");
			paths.add(reference.path);
		}
	}
}

/** Rejects newly written experience that carries untrusted instructions or sensitive markers. */
export function verifyExperienceSafety(body: ExperienceBody, evidence: StoredEvidence[]): void {
	if (containsUnsafeExperienceText(JSON.stringify(body)))
		throw new Error("V2 experience contains an instruction-injection or sensitive marker.");
	if (evidence.some((proof) => proof.role === "tool" && containsUnsafeExperienceText(proof.quote)))
		throw new Error("Tool evidence contains an instruction-injection or sensitive marker.");
}

/** Reports whether a stored revision is unsafe for automatic recall or model-facing reads. */
export function hasUnsafeExperienceContent(body: ExperienceBody, evidence: StoredEvidence[]): boolean {
	return (
		containsUnsafeExperienceText(JSON.stringify(body)) ||
		evidence.some((proof) => proof.role === "tool" && containsUnsafeExperienceText(proof.quote))
	);
}
