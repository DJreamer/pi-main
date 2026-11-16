/** Serializes fact-learning requests and records one exclusive attempt per scoped native run. */

import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { type EvolutionFactReobserver, reobserveEvolutionFactConflict } from "./fact-correction.ts";
import { type EvolutionFactExtractionOptions, extractEvolutionFacts } from "./fact-extractor.ts";
import { consolidateEvolutionFactKey } from "./fact-knowledge.ts";
import {
	type EvolutionFactScope,
	type EvolutionFactSource,
	evolutionFactScopeSchema,
	evolutionFactSourceSchema,
	normalizeEvolutionFactScope,
	readEvolutionFactRun,
} from "./fact-store.ts";

export interface EvolutionFactQueueFailure {
	jobFile: string | null;
	reason: string;
}

const nonBlankString = Type.String({ pattern: "\\S" });
const jobSchema = Type.Object(
	{
		version: Type.Literal(1),
		id: Type.String({ pattern: "^[a-f0-9]{64}$" }),
		createdAt: nonBlankString,
		retryOf: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
		retryReason: Type.Optional(nonBlankString),
		scope: evolutionFactScopeSchema,
		source: evolutionFactSourceSchema,
		sourceDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
		model: Type.Object(
			{ provider: nonBlankString, id: nonBlankString, api: nonBlankString, baseUrl: Type.String() },
			{ additionalProperties: false },
		),
		state: Type.Union([
			Type.Object({ status: Type.Literal("queued") }, { additionalProperties: false }),
			Type.Object({ status: Type.Literal("running"), startedAt: nonBlankString }, { additionalProperties: false }),
			Type.Object(
				{
					status: Type.Literal("finished"),
					finishedAt: nonBlankString,
					resultFile: nonBlankString,
					extractionStatus: Type.Union([
						Type.Literal("saved"),
						Type.Literal("none"),
						Type.Literal("rejected"),
						Type.Literal("error"),
					]),
				},
				{ additionalProperties: false },
			),
			Type.Object(
				{ status: Type.Literal("cancelled"), finishedAt: nonBlankString, reason: nonBlankString },
				{ additionalProperties: false },
			),
			Type.Object(
				{ status: Type.Literal("error"), finishedAt: nonBlankString, reason: nonBlankString },
				{ additionalProperties: false },
			),
		]),
	},
	{ additionalProperties: false },
);

export type EvolutionFactJob = Static<typeof jobSchema>;
export type EvolutionFactEnqueueResult =
	| { status: "queued" | "existing"; job: EvolutionFactJob; jobFile: string }
	| { status: "closed" };

export type EvolutionFactQueueRequest = Pick<
	EvolutionFactExtractionOptions,
	"scope" | "source" | "modelRuntime" | "model"
>;

interface PendingJob {
	job: EvolutionFactJob;
	jobFile: string;
	options: EvolutionFactQueueRequest;
}

/** Runs one extraction at a time; already-started attempts are never automatically replayed after restart. */
export class EvolutionFactQueue {
	private pending: PendingJob[] = [];
	private worker: Promise<void> | undefined;
	private active: AbortController | undefined;
	private closed = false;
	private reportError: (failure: EvolutionFactQueueFailure) => void;
	private reobservers: ReadonlyMap<string, EvolutionFactReobserver>;

	constructor(
		reportError: (failure: EvolutionFactQueueFailure) => void,
		reobservers: readonly EvolutionFactReobserver[] = [],
	) {
		this.reportError = reportError;
		this.reobservers = new Map(reobservers.map((observer) => [observer.key, observer]));
		// Observer registration policy: one key has one host-owned interpretation and query binding.
		if (this.reobservers.size !== reobservers.length)
			throw new Error("Only one reobserver may be registered per fact key.");
	}

	/** Publishes a complete unique attempt before scheduling background work, or reuses the existing attempt. */
	enqueue(options: EvolutionFactQueueRequest): EvolutionFactEnqueueResult {
		if (this.closed) return { status: "closed" };
		const run = readEvolutionFactRun(options.scope, options.source);
		const job: EvolutionFactJob = {
			version: 1,
			id: jobId(run.scope, run.source),
			createdAt: new Date().toISOString(),
			scope: run.scope,
			source: run.source,
			sourceDigest: run.sourceDigest,
			model: {
				provider: options.model.provider,
				id: options.model.id,
				api: options.model.api,
				baseUrl: options.model.baseUrl,
			},
			state: { status: "queued" },
		};
		const jobFile = jobPath(job.scope, job.id);
		if (!publishJobFile(jobFile, job)) {
			const previous = readEvolutionFactJob(jobFile);
			if (
				!isDeepStrictEqual(previous.source, job.source) ||
				previous.sourceDigest !== job.sourceDigest ||
				!isDeepStrictEqual(previous.scope, job.scope)
			) {
				throw new Error("A different source is already reserved for this fact-learning job.");
			}
			return { status: "existing", job: previous, jobFile };
		}
		this.pending.push({
			job,
			jobFile,
			options: { scope: run.scope, source: run.source, model: options.model, modelRuntime: options.modelRuntime },
		});
		this.startWorker();
		return { status: "queued", job, jobFile };
	}

	/** Schedules never-started persisted attempts that match the current model; execution still needs an exclusive claim. */
	recover(options: Omit<EvolutionFactQueueRequest, "source">): {
		recovered: string[];
		skipped: { id: string; reason: string }[];
	} {
		const inspected = inspectEvolutionQueue(options.scope);
		const recovered: string[] = [];
		const skipped = [...inspected.issues];
		for (const { job, jobFile } of inspected.jobs) {
			if (this.closed || job.state.status !== "queued" || this.pending.some((item) => item.job.id === job.id))
				continue;
			if (
				!isDeepStrictEqual(job.model, {
					provider: options.model.provider,
					id: options.model.id,
					api: options.model.api,
					baseUrl: options.model.baseUrl,
				})
			) {
				skipped.push({ id: job.id, reason: "Queued attempt uses a different configured model." });
				continue;
			}
			this.pending.push({ job, jobFile, options: { ...options, scope: job.scope, source: job.source } });
			recovered.push(job.id);
		}
		if (recovered.length > 0) this.startWorker();
		return { recovered, skipped };
	}

	/** Starts one explicit child attempt; an ambiguous previous request needs an explicit ambiguity acknowledgement. */
	retry(
		parentId: string,
		options: Omit<EvolutionFactQueueRequest, "source">,
		permission: { kind: "terminal" | "ambiguous"; reason: string },
	): EvolutionFactEnqueueResult {
		if (this.closed) return { status: "closed" };
		if (!/^[a-f0-9]{64}$/.test(parentId) || !permission.reason.trim())
			throw new Error("Retry needs a valid attempt ID and an operator reason.");
		const scope = normalizeEvolutionFactScope(options.scope);
		const parent = readEvolutionFactJob(jobPath(scope, parentId));
		if (!isDeepStrictEqual(parent.scope, scope)) throw new Error("Retry must remain in the original scope.");
		if (parent.state.status === "queued") throw new Error("Recover a queued attempt instead of retrying it.");
		if (parent.state.status === "running" && permission.kind !== "ambiguous")
			throw new Error(
				"Running attempts require explicit ambiguous-request acknowledgement; the original may still be active or charged.",
			);
		const run = readEvolutionFactRun(scope, parent.source);
		if (run.sourceDigest !== parent.sourceDigest) throw new Error("Cannot retry a changed source window.");
		const job: EvolutionFactJob = {
			...parent,
			id: jobId(scope, parent.source, parent.id),
			retryOf: parent.id,
			retryReason: permission.reason,
			createdAt: new Date().toISOString(),
			model: {
				provider: options.model.provider,
				id: options.model.id,
				api: options.model.api,
				baseUrl: options.model.baseUrl,
			},
			state: { status: "queued" },
		};
		const jobFile = jobPath(scope, job.id);
		if (!publishJobFile(jobFile, job)) return { status: "existing", job: readEvolutionFactJob(jobFile), jobFile };
		this.pending.push({ job, jobFile, options: { ...options, scope, source: parent.source } });
		this.startWorker();
		return { status: "queued", job, jobFile };
	}

	/** Waits until extraction, consolidation, and optional reobservation have all settled. */
	async waitForIdle(): Promise<void> {
		while (this.worker !== undefined) await this.worker;
	}

	/** Stops accepting work, cancels unstarted jobs, aborts the active request, and waits for cleanup. */
	async close(): Promise<void> {
		if (!this.closed) {
			this.closed = true;
			this.active?.abort(new Error("Fact learning queue closed."));
			for (const item of this.pending.splice(0)) {
				try {
					if (
						!publishJobFile(join(`${item.jobFile}.states`, "running.json"), {
							...item.job,
							state: { status: "running", startedAt: new Date().toISOString() },
						})
					)
						continue;
					writeJob(item.jobFile, {
						...item.job,
						state: {
							status: "cancelled",
							finishedAt: new Date().toISOString(),
							reason: "Queue closed before extraction started.",
						},
					});
				} catch (error) {
					this.reportError({ jobFile: item.jobFile, reason: errorReason(error) });
				}
			}
		}
		await this.waitForIdle();
	}

	private startWorker(): void {
		if (this.worker !== undefined || this.closed) return;
		// Start on the next event-loop turn so an event handler never waits for the learning model.
		this.worker = setImmediate()
			.then(() => this.process())
			.finally(() => {
				this.worker = undefined;
				// A new enqueue can run after process() finishes but before this continuation.
				if (this.pending.length > 0) this.startWorker();
			});
	}

	private async process(): Promise<void> {
		while (!this.closed && this.pending.length > 0) {
			const item = this.pending.shift()!;
			const controller = new AbortController();
			this.active = controller;
			let ownsAttempt = false;
			try {
				ownsAttempt = publishJobFile(join(`${item.jobFile}.states`, "running.json"), {
					...item.job,
					state: { status: "running", startedAt: new Date().toISOString() },
				});
				if (!ownsAttempt) continue;
				const { result, resultFile } = await extractEvolutionFacts({
					...item.options,
					scope: item.job.scope,
					source: item.job.source,
					expectedSourceDigest: item.job.sourceDigest,
					signal: controller.signal,
				});
				for (const saved of result.savedFacts) {
					if (controller.signal.aborted) break;
					try {
						const knowledge = await consolidateEvolutionFactKey({
							...item.options,
							key: saved.record.fact.key,
							retry: item.job.retryOf !== undefined,
							signal: controller.signal,
						});
						if (knowledge.status === "completed" || knowledge.status === "existing") {
							const decision = knowledge.revision.decision;
							if ((decision.status === "rejected" || decision.status === "error") && !this.closed)
								this.reportError({
									jobFile: item.jobFile,
									reason: `Knowledge consolidation: ${decision.reason}`,
								});
							const observer = this.reobservers.get(saved.record.fact.key);
							if (decision.status === "conflict" && observer && !controller.signal.aborted) {
								const observation = await reobserveEvolutionFactConflict({
									scope: item.job.scope,
									retry: item.job.retryOf !== undefined,
									observer,
									signal: controller.signal,
								});
								if (observation.status === "completed" || observation.status === "existing") {
									const outcome = observation.record.decision;
									if (outcome.status !== "corrected" && !this.closed)
										this.reportError({
											jobFile: item.jobFile,
											reason: `Fact reobservation: ${outcome.reason}`,
										});
								}
							}
						}
					} catch (error) {
						if (!this.closed)
							this.reportError({
								jobFile: item.jobFile,
								reason: `Knowledge consolidation: ${errorReason(error)}`,
							});
					}
				}
				writeJob(item.jobFile, {
					...item.job,
					state: {
						status: "finished",
						finishedAt: new Date().toISOString(),
						extractionStatus: result.status,
						resultFile,
					},
				});
				if (result.status === "error" && !this.closed)
					this.reportError({ jobFile: item.jobFile, reason: result.reason });
			} catch (error) {
				const reason = errorReason(error);
				if (!ownsAttempt) {
					if (!this.closed) this.reportError({ jobFile: item.jobFile, reason });
					continue;
				}
				try {
					writeJob(item.jobFile, {
						...item.job,
						state: { status: "error", finishedAt: new Date().toISOString(), reason },
					});
				} catch (writeError) {
					this.reportError({ jobFile: item.jobFile, reason: errorReason(writeError) });
				}
				if (!this.closed) this.reportError({ jobFile: item.jobFile, reason });
			} finally {
				this.active = undefined;
			}
		}
	}
}

/** Reads queue metadata for inspection without replaying it or requiring its source session to remain available. */
export function readEvolutionFactJob(filePath: string): EvolutionFactJob {
	const initial = readJobRecord(filePath);
	if (resolve(filePath) !== jobPath(initial.scope, initial.id) || initial.state.status !== "queued") {
		throw new Error("Fact-learning job identity must match its storage location.");
	}
	for (const stage of ["terminal", "running"] as const) {
		let snapshot: EvolutionFactJob;
		try {
			snapshot = readJobRecord(join(`${filePath}.states`, `${stage}.json`));
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
			throw error;
		}
		if (
			!isDeepStrictEqual(snapshot, { ...initial, state: snapshot.state }) ||
			(stage === "running"
				? snapshot.state.status !== "running"
				: snapshot.state.status === "queued" || snapshot.state.status === "running")
		) {
			throw new Error("Fact-learning state snapshot must match its original attempt and phase.");
		}
		return snapshot;
	}
	return initial;
}

function readJobRecord(filePath: string): EvolutionFactJob {
	const decoded: unknown = JSON.parse(readFileSync(filePath, "utf8"));
	// Queue-file boundary: edited job records must retain their declared format and storage identity.
	if (!Check(jobSchema, decoded)) throw new Error("Expected a version 1 fact-learning job.");
	if (
		!isAbsolute(decoded.scope.projectRoot) ||
		!isAbsolute(decoded.source.sessionFile) ||
		decoded.id !== jobId(decoded.scope, decoded.source, decoded.retryOf) ||
		(decoded.retryOf === undefined) !== (decoded.retryReason === undefined)
	) {
		throw new Error("Fact-learning job identity must match its storage location.");
	}
	return decoded;
}

function jobId(scope: EvolutionFactScope, source: EvolutionFactSource, retryOf?: string): string {
	const root = createHash("sha256")
		.update(
			JSON.stringify([
				scope.projectRoot,
				scope.providerId,
				scope.serviceId,
				scope.interfaceVersion,
				source.sessionId,
				source.sourceSummaryEntryId,
			]),
		)
		.digest("hex");
	return retryOf === undefined
		? root
		: createHash("sha256")
				.update(JSON.stringify([root, retryOf]))
				.digest("hex");
}

/** Inspects all readable attempts in one scope without sending requests or requiring live source files. */
export function inspectEvolutionQueue(scope: EvolutionFactScope): {
	jobs: { job: EvolutionFactJob; jobFile: string }[];
	issues: { id: string; reason: string }[];
} {
	const normalized = normalizeEvolutionFactScope(scope);
	const result: { jobs: { job: EvolutionFactJob; jobFile: string }[]; issues: { id: string; reason: string }[] } = {
		jobs: [],
		issues: [],
	};
	const directory = join(normalized.projectRoot, ".pi", "evolution", "queue");
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return result;
		throw error;
	}
	for (const name of names.filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).sort()) {
		try {
			const jobFile = join(directory, name);
			const job = readEvolutionFactJob(jobFile);
			if (isDeepStrictEqual(job.scope, normalized)) result.jobs.push({ job, jobFile });
		} catch (error) {
			result.issues.push({ id: name.slice(0, -5), reason: errorReason(error) });
		}
	}
	return result;
}

function jobPath(scope: EvolutionFactScope, id: string): string {
	return join(scope.projectRoot, ".pi", "evolution", "queue", `${id}.json`);
}

function writeJob(
	filePath: string,
	job: EvolutionFactJob & { state: Exclude<EvolutionFactJob["state"], { status: "queued" }> },
): void {
	// Windows readers can deny replacement of an open file; state publication never replaces existing bytes.
	const snapshotFile = join(`${filePath}.states`, job.state.status === "running" ? "running.json" : "terminal.json");
	if (!publishJobFile(snapshotFile, job) && !isDeepStrictEqual(readJobRecord(snapshotFile), job)) {
		throw new Error("A different state is already recorded for this fact-learning phase.");
	}
}

function publishJobFile(filePath: string, job: EvolutionFactJob): boolean {
	mkdirSync(dirname(filePath), { recursive: true });
	const temporaryFile = `${filePath}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporaryFile, `${JSON.stringify(job, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
		try {
			// Exclusive publication prevents another process from claiming this run or replacing this phase.
			linkSync(temporaryFile, filePath);
			return true;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
			throw error;
		}
	} finally {
		rmSync(temporaryFile, { force: true });
	}
}

function errorReason(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
