/** Applies append-only operator decisions to facts, skills, and preferences without rewriting observations. */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import {
	type EvolutionFactScope,
	evolutionFactScopeSchema,
	listEvolutionFactIds,
	normalizeEvolutionFactScope,
	readEvolutionFact,
	type StoredEvolutionFact,
} from "./fact-store.ts";
import { listEvolutionMemoryIds, readEvolutionMemory, type StoredEvolutionMemory } from "./memory-store.ts";
import { evolutionDigest, isMissingEvolutionFile, publishEvolutionJSON, readEvolutionJSON } from "./storage.ts";

export type EvolutionObservationKind = "fact" | "skill" | "preference";
export type EvolutionLibraryItem =
	| { kind: "fact"; record: StoredEvolutionFact }
	| { kind: "skill" | "preference"; record: StoredEvolutionMemory };
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const text = Type.String({ pattern: "\\S" });
const kindSchema = Type.Union([Type.Literal("fact"), Type.Literal("skill"), Type.Literal("preference")]);
const valueSchema = Type.Union([
	Type.Object(
		{
			kind: Type.Literal("enabled"),
			observationKind: kindSchema,
			id: hash,
			enabled: Type.Boolean(),
			fingerprint: hash,
		},
		{ additionalProperties: false },
	),
	Type.Object(
		{
			kind: Type.Literal("selection"),
			observationKind: kindSchema,
			key: text,
			id: Type.Union([hash, Type.Null()]),
			groupDigest: hash,
		},
		{ additionalProperties: false },
	),
]);
type PolicyValue = Static<typeof valueSchema>;
const eventSchema = Type.Object(
	{
		version: Type.Literal(1),
		id: hash,
		scope: evolutionFactScopeSchema,
		resource: text,
		previousId: Type.Union([hash, Type.Null()]),
		previousValue: Type.Union([valueSchema, Type.Null()]),
		value: valueSchema,
		createdAt: text,
		reason: text,
	},
	{ additionalProperties: false },
);
export type EvolutionPolicyEvent = Static<typeof eventSchema>;

export function listEvolutionLibrary(scope: EvolutionFactScope): {
	items: EvolutionLibraryItem[];
	issues: { id: string; reason: string }[];
} {
	const items: EvolutionLibraryItem[] = [];
	const issues: { id: string; reason: string }[] = [];
	for (const [kind, ids] of [
		["fact", listEvolutionFactIds(scope)],
		["memory", listEvolutionMemoryIds(scope)],
	] as const) {
		for (const id of ids) {
			try {
				if (kind === "fact") items.push({ kind, record: readEvolutionFact(scope, id) });
				else {
					const record = readEvolutionMemory(scope, id);
					items.push({ kind: record.memory.kind, record });
				}
			} catch (error) {
				issues.push({ id, reason: error instanceof Error ? error.message : String(error) });
			}
		}
	}
	return { items, issues };
}

export function evolutionObservationKey(item: EvolutionLibraryItem): string {
	return item.kind === "fact" ? item.record.fact.key : item.record.memory.key;
}

export function evolutionObservationReference(item: EvolutionLibraryItem) {
	return {
		kind: item.kind,
		id: item.record.id,
		sourceDigest: item.record.sourceDigest,
		contentDigest: evolutionDigest(item.kind === "fact" ? item.record.fact : item.record.memory),
	};
}

export function isEvolutionObservationEnabled(scope: EvolutionFactScope, item: EvolutionLibraryItem): boolean {
	const event = readHead(scope, `enabled:${item.kind}:${item.record.id}`);
	if (!event) return true;
	if (event.value.kind !== "enabled") throw new Error("Expected an observation lifecycle decision.");
	return event.value.enabled && event.value.fingerprint === evolutionDigest(evolutionObservationReference(item));
}

export function getEvolutionSelection(
	scope: EvolutionFactScope,
	kind: EvolutionObservationKind,
	key: string,
	items: EvolutionLibraryItem[],
): { id: string; eventId: string; reason: string } | null {
	const event = readHead(scope, `selection:${kind}:${key}`);
	if (!event) return null;
	if (event.value.kind !== "selection") throw new Error("Expected a key selection decision.");
	if (event.value.observationKind !== kind || event.value.key !== key)
		throw new Error("Selection must remain bound to its declared key and kind.");
	if (event.value.groupDigest !== groupDigest(items)) return null;
	if (event.value.id !== null && !items.some((item) => item.record.id === event.value.id))
		throw new Error("Selected observation is absent from its bound group.");
	return event.value.id === null ? null : { id: event.value.id, eventId: event.id, reason: event.reason };
}

export function setEvolutionObservationEnabled(
	scope: EvolutionFactScope,
	kind: EvolutionObservationKind,
	id: string,
	enabled: boolean,
	reason: string,
): EvolutionPolicyEvent {
	const normalized = normalizeEvolutionFactScope(scope);
	const item = readItem(normalized, kind, id);
	return appendPolicy(
		normalized,
		`enabled:${kind}:${id}`,
		{
			kind: "enabled",
			observationKind: kind,
			id,
			enabled,
			fingerprint: evolutionDigest(evolutionObservationReference(item)),
		},
		reason,
	);
}

export function selectEvolutionObservation(
	scope: EvolutionFactScope,
	kind: EvolutionObservationKind,
	key: string,
	id: string | null,
	reason: string,
): EvolutionPolicyEvent {
	const normalized = normalizeEvolutionFactScope(scope);
	const items = listEvolutionLibrary(normalized).items.filter(
		(item) =>
			item.kind === kind && evolutionObservationKey(item) === key && isEvolutionObservationEnabled(normalized, item),
	);
	if (items.length === 0 || (id !== null && !items.some((item) => item.record.id === id)))
		throw new Error("Selection must identify an enabled observation in the current key group.");
	return appendPolicy(
		normalized,
		`selection:${kind}:${key}`,
		{ kind: "selection", observationKind: kind, key, id, groupDigest: groupDigest(items) },
		reason,
	);
}

/** Rolls back only the current decision; history and the rolled-back event remain intact. */
export function rollbackEvolutionPolicy(
	scope: EvolutionFactScope,
	eventId: string,
	reason: string,
): EvolutionPolicyEvent {
	if (!/^[a-f0-9]{64}$/.test(eventId)) throw new Error("Policy event ID must be a SHA-256 ID.");
	const normalized = normalizeEvolutionFactScope(scope);
	const event = readEvent(join(policyDirectory(normalized), "events", `${eventId}.json`), normalized);
	if (readHead(normalized, event.resource)?.id !== event.id)
		throw new Error("Only the current policy event can be rolled back.");
	const value =
		event.previousValue ??
		(event.value.kind === "enabled" ? { ...event.value, enabled: true } : { ...event.value, id: null });
	return appendPolicy(normalized, event.resource, value, reason);
}

function readItem(scope: EvolutionFactScope, kind: EvolutionObservationKind, id: string): EvolutionLibraryItem {
	if (kind === "fact") return { kind, record: readEvolutionFact(scope, id) };
	const record = readEvolutionMemory(scope, id);
	if (record.memory.kind !== kind) throw new Error("Memory kind must match its observation.");
	return { kind, record };
}

function groupDigest(items: EvolutionLibraryItem[]): string {
	return evolutionDigest(
		items.map(evolutionObservationReference).sort((left, right) => left.id.localeCompare(right.id)),
	);
}

function policyDirectory(scope: EvolutionFactScope): string {
	return join(scope.projectRoot, ".pi", "evolution", "policies", evolutionDigest(scope));
}

function readEvent(path: string, scope: EvolutionFactScope): EvolutionPolicyEvent {
	const decoded = readEvolutionJSON(path);
	// Policy-file boundary: operator decisions cannot escape their scope or invent malformed references.
	if (!Check(eventSchema, decoded) || !isDeepStrictEqual(decoded.scope, scope))
		throw new Error("Invalid evolution policy event.");
	return decoded;
}

function readHead(scope: EvolutionFactScope, resource: string): EvolutionPolicyEvent | null {
	let previous: EvolutionPolicyEvent | null = null;
	const directory = join(policyDirectory(scope), evolutionDigest(resource));
	for (let depth = 0; depth < 10_000; depth++) {
		let event: EvolutionPolicyEvent;
		try {
			event = readEvent(join(directory, `${previous?.id ?? "root"}.json`), scope);
		} catch (error) {
			if (isMissingEvolutionFile(error)) return previous;
			throw error;
		}
		if (
			event.resource !== resource ||
			event.previousId !== (previous?.id ?? null) ||
			!isDeepStrictEqual(event.previousValue, previous?.value ?? null)
		)
			throw new Error("Evolution policy history must form one consistent chain.");
		previous = event;
	}
	throw new Error("Evolution policy history exceeds its traversal budget.");
}

function appendPolicy(
	scope: EvolutionFactScope,
	resource: string,
	value: PolicyValue,
	reason: string,
): EvolutionPolicyEvent {
	if (!reason.trim()) throw new Error("Operator decisions require a reason.");
	for (let retry = 0; retry < 4; retry++) {
		const previous = readHead(scope, resource);
		const event: EvolutionPolicyEvent = {
			version: 1,
			id: evolutionDigest([randomUUID(), scope, resource, previous?.id, value]),
			scope,
			resource,
			previousId: previous?.id ?? null,
			previousValue: previous?.value ?? null,
			value,
			createdAt: new Date().toISOString(),
			reason,
		};
		publishEvolutionJSON(join(policyDirectory(scope), "events", `${event.id}.json`), event);
		if (
			publishEvolutionJSON(
				join(policyDirectory(scope), evolutionDigest(resource), `${previous?.id ?? "root"}.json`),
				event,
			)
		)
			return event;
	}
	throw new Error("Evolution policy changed concurrently; retry the operator action.");
}
