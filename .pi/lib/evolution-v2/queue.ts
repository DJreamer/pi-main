/** Persists review jobs, claims each attempt once, and requires explicit retries after ambiguous provider execution. */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import {
	type EvolutionFactScope,
	evolutionFactScopeSchema,
	evolutionFactSourceSchema,
	readEvolutionFactRun,
} from "../evolution/fact-store.ts";
import { evolutionDigest, publishEvolutionJSON, readEvolutionJSON } from "../evolution/storage.ts";
import { type ReviewOptions, reviewExperience } from "./review.ts";
import { scopeDirectory } from "./store.ts";
import { hash, reviewedWorkflow, text } from "./types.ts";
import { retrievalSettingsHash } from "./vector-index.ts";

const modelSchema = Type.Object(
	{ provider: text, id: text, api: text, baseUrl: text },
	{ additionalProperties: false },
);
const jobSchema = Type.Object(
	{
		version: Type.Literal(2),
		id: hash,
		scope: evolutionFactScopeSchema,
		source: evolutionFactSourceSchema,
		sourceDigest: hash,
		model: modelSchema,
		toolNames: Type.Array(text),
		retrievalHash: Type.Optional(hash),
		workflow: Type.Optional(Type.Literal(reviewedWorkflow)),
		createdAt: text,
		retryOf: Type.Union([hash, Type.Null()]),
		retryReason: Type.Union([text, Type.Null()]),
	},
	{ additionalProperties: false },
);
type ReviewJob = Static<typeof jobSchema>;
const outcomeSchema = Type.Object(
	{
		status: text,
		infrastructureFailure: Type.Boolean(),
		resultFile: Type.Union([text, Type.Null()]),
		reason: Type.Union([text, Type.Null()]),
		finishedAt: text,
	},
	{ additionalProperties: false },
);
type JobOutcome = Static<typeof outcomeSchema>;
export type QueueBase = Omit<ReviewOptions, "source" | "expectedSourceDigest" | "signal">;
export interface QueueFailure {
	jobFile: string | null;
	reason: string;
}

/** Serializes review requests while complete immutable claims prevent duplicate sends across processes. */
export class EvolutionV2Queue {
	private pending: { job: ReviewJob; options: ReviewOptions }[] = [];
	private pendingIds = new Set<string>();
	private running: Promise<void> | null = null;
	private closed = false;
	private failure: string | null = null;
	private onError: (failure: QueueFailure) => void;

	constructor(onError: (failure: QueueFailure) => void) {
		this.onError = onError;
	}

	enqueue(options: ReviewOptions, retry: { id: string; reason: string } | null = null): string {
		if (this.closed) throw new Error("The V2 review queue is closed.");
		if (this.failure) throw new Error(`V2 review queue stopped; explicit retry is required: ${this.failure}`);
		const run = readEvolutionFactRun(options.scope, options.source);
		const model = {
			provider: options.model.provider,
			id: options.model.id,
			api: options.model.api,
			baseUrl: options.model.baseUrl,
		};
		const identity = {
			scope: run.scope,
			source: run.source,
			sourceDigest: run.sourceDigest,
			model,
			toolNames: [...options.toolNames].sort(),
			...(options.workflow ? { workflow: options.workflow } : {}),
			...(options.retrieval?.mode === "hybrid" ? { retrievalHash: retrievalSettingsHash(options.retrieval) } : {}),
			retryOf: retry?.id ?? null,
		};
		const job: ReviewJob = {
			version: 2,
			...identity,
			id: evolutionDigest(identity),
			createdAt: new Date().toISOString(),
			retryReason: retry?.reason ?? null,
		};
		const path = jobPath(run.scope, job.id);
		publishEvolutionJSON(path, job);
		const stored = readJob(run.scope, job.id);
		if (evolutionDigest({ ...identity }) !== stored.id) throw new Error("V2 job identity changed.");
		this.schedule(stored, options);
		return job.id;
	}

	/** Recovers only attempts with no provider claim; claimed or finished attempts are never silently resent. */
	recover(options: QueueBase): {
		recovered: string[];
		skipped: { id: string; reason: string }[];
	} {
		if (this.failure) throw new Error("A failed review queue requires an explicit retry, not automatic recovery.");
		const inspected = inspectV2Queue(options.scope);
		const recovered: string[] = [];
		const skipped = [...inspected.issues];
		for (const item of inspected.jobs) {
			if (item.job.state.status !== "queued") continue;
			try {
				const job = readJob(options.scope, item.job.id);
				if (
					job.workflow !== options.workflow ||
					job.model.provider !== options.model.provider ||
					job.model.id !== options.model.id ||
					job.model.api !== options.model.api ||
					job.model.baseUrl !== options.model.baseUrl ||
					evolutionDigest(job.toolNames) !== evolutionDigest([...options.toolNames].sort()) ||
					job.retrievalHash !==
						(options.retrieval?.mode === "hybrid" ? retrievalSettingsHash(options.retrieval) : undefined)
				)
					throw new Error("Queued V2 model or tool declarations differ; no automatic replay.");
				const run = readEvolutionFactRun(options.scope, job.source);
				if (run.sourceDigest !== job.sourceDigest) throw new Error("Queued V2 native source changed.");
				this.schedule(job, {
					...options,
					source: job.source,
					expectedSourceDigest: job.sourceDigest,
				});
				recovered.push(job.id);
			} catch (error) {
				skipped.push({
					id: item.job.id,
					reason: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return { recovered, skipped };
	}

	/** Starts a new linked attempt only after an explicit terminal or ambiguous retry decision. */
	retry(scope: EvolutionFactScope, id: string, options: QueueBase, reason: string, ambiguous: boolean): string {
		if (!reason.trim()) throw new Error("Explicit V2 retry requires a reason.");
		const job = readJob(scope, id);
		const directory = join(scopeDirectory(scope), "queue", id);
		if (this.pendingIds.has(id)) throw new Error("V2 attempt is still active in this process.");
		if (!existsSync(join(directory, "outcome.json")) && !ambiguous)
			throw new Error("Use an explicit ambiguous retry for a claimed attempt without an outcome.");
		if (!existsSync(join(directory, "claim.json"))) throw new Error("Unclaimed V2 attempts should be recovered.");
		if (
			job.workflow !== options.workflow ||
			job.model.provider !== options.model.provider ||
			job.model.id !== options.model.id ||
			job.model.api !== options.model.api ||
			job.model.baseUrl !== options.model.baseUrl ||
			evolutionDigest(job.toolNames) !== evolutionDigest([...options.toolNames].sort()) ||
			job.retrievalHash !==
				(options.retrieval?.mode === "hybrid" ? retrievalSettingsHash(options.retrieval) : undefined)
		)
			throw new Error("V2 retry must retain the original model and tool declarations.");
		if (readEvolutionFactRun(scope, job.source).sourceDigest !== job.sourceDigest)
			throw new Error("Cannot retry changed V2 native evidence.");
		this.failure = null;
		return this.enqueue(
			{
				...options,
				source: job.source,
				expectedSourceDigest: job.sourceDigest,
			},
			{ id, reason },
		);
	}

	async waitForIdle(): Promise<void> {
		while (this.running) await this.running;
		if (this.failure) throw new Error(this.failure);
	}
	async close(): Promise<void> {
		this.closed = true;
		try {
			await this.waitForIdle();
		} catch (error) {
			this.closed = false;
			throw error;
		}
	}

	private schedule(job: ReviewJob, options: ReviewOptions): void {
		const directory = join(scopeDirectory(job.scope), "queue", job.id);
		if (
			this.pendingIds.has(job.id) ||
			existsSync(join(directory, "claim.json")) ||
			existsSync(join(directory, "outcome.json"))
		)
			return;
		this.pendingIds.add(job.id);
		this.pending.push({ job, options });
		if (!this.running) {
			// Defer until the completed main run has unwound its native events and usage reporting.
			this.running = Promise.resolve()
				.then(() => this.drain())
				.finally(() => {
					this.running = null;
					if (this.pending.length) this.schedulePending();
				});
		}
	}

	private schedulePending(): void {
		this.running = Promise.resolve()
			.then(() => this.drain())
			.finally(() => {
				this.running = null;
				if (this.pending.length) this.schedulePending();
			});
	}

	private async drain(): Promise<void> {
		while (this.pending.length) {
			const item = this.pending.shift()!;
			const directory = join(scopeDirectory(item.job.scope), "queue", item.job.id);
			try {
				if (
					!publishEvolutionJSON(join(directory, "claim.json"), {
						jobId: item.job.id,
						pid: process.pid,
						claimedAt: new Date().toISOString(),
						providerMayHaveBeenSent: true,
					})
				)
					continue;
				let outcome: JobOutcome;
				try {
					const reviewed = await reviewExperience({
						...item.options,
						expectedSourceDigest: item.job.sourceDigest,
					});
					outcome = {
						status: reviewed.result.status,
						infrastructureFailure: reviewed.result.infrastructureFailure,
						resultFile: reviewed.resultFile,
						reason: reviewed.result.reason,
						finishedAt: new Date().toISOString(),
					};
				} catch (error) {
					outcome = {
						status: "error",
						infrastructureFailure: true,
						resultFile: null,
						reason: error instanceof Error ? error.message : String(error),
						finishedAt: new Date().toISOString(),
					};
				}
				publishEvolutionJSON(join(directory, "outcome.json"), outcome);
				if (outcome.infrastructureFailure) {
					this.failure = outcome.reason ?? "V2 review infrastructure failure.";
					this.pending = [];
					this.pendingIds.clear();
					this.onError({
						jobFile: jobPath(item.job.scope, item.job.id),
						reason: outcome.reason ?? "V2 review infrastructure failure.",
					});
				}
			} catch (error) {
				this.failure = error instanceof Error ? error.message : String(error);
				this.pending = [];
				this.pendingIds.clear();
				this.onError({
					jobFile: jobPath(item.job.scope, item.job.id),
					reason: error instanceof Error ? error.message : String(error),
				});
			} finally {
				this.pendingIds.delete(item.job.id);
			}
		}
	}
}

/** Exposes settled review attempts in the same queue-state envelope used by frozen evaluation readiness checks. */
export function inspectV2Queue(scope: EvolutionFactScope): {
	jobs: {
		jobFile: string;
		job: ReviewJob & {
			state: {
				status: "queued" | "running" | "finished";
				reviewStatus?: string;
				infrastructureFailure?: boolean;
				resultFile?: string | null;
			};
		};
	}[];
	issues: { id: string; reason: string }[];
} {
	const root = join(scopeDirectory(scope), "queue");
	const jobs: ReturnType<typeof inspectV2Queue>["jobs"] = [];
	const issues: { id: string; reason: string }[] = [];
	if (!existsSync(root)) return { jobs, issues };
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
		try {
			const job = readJob(scope, entry.name);
			const directory = join(root, entry.name);
			let state: ReturnType<typeof inspectV2Queue>["jobs"][number]["job"]["state"] = {
				status: existsSync(join(directory, "claim.json")) ? "running" : "queued",
			};
			if (existsSync(join(directory, "outcome.json"))) {
				const decoded = readEvolutionJSON(join(directory, "outcome.json"));
				if (!Check(outcomeSchema, decoded)) throw new Error("Invalid V2 review outcome.");
				if (
					decoded.resultFile &&
					!decoded.resultFile.startsWith(`${join(scopeDirectory(scope), "reviews")}\\`) &&
					!decoded.resultFile.startsWith(`${join(scopeDirectory(scope), "reviews")}/`)
				)
					throw new Error("V2 review outcome points outside its evidence directory.");
				state = {
					status: "finished",
					reviewStatus: decoded.status,
					infrastructureFailure: decoded.infrastructureFailure,
					resultFile: decoded.resultFile,
				};
			}
			jobs.push({
				jobFile: jobPath(scope, entry.name),
				job: { ...job, state },
			});
		} catch (error) {
			issues.push({
				id: entry.name,
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return { jobs, issues };
}

function jobPath(scope: EvolutionFactScope, id: string): string {
	return join(scopeDirectory(scope), "queue", id, "job.json");
}

function readJob(scope: EvolutionFactScope, id: string): ReviewJob {
	if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Expected a V2 job ID.");
	const decoded = readEvolutionJSON(jobPath(scope, id));
	if (!Check(jobSchema, decoded)) throw new Error("Invalid V2 queued job.");
	const { version: _version, id: storedId, createdAt: _createdAt, retryReason: _reason, ...identity } = decoded;
	if (
		storedId !== id ||
		evolutionDigest(identity) !== id ||
		evolutionDigest(decoded.scope) !== evolutionDigest(readEvolutionFactRun(scope, decoded.source).scope)
	)
		throw new Error("V2 queued identity or scope changed.");
	return decoded;
}
