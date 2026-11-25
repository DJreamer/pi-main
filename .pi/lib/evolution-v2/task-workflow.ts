/** Selects scoped skill revisions and checks delivery against the current task's native actions. */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { evolutionDigest } from "../evolution/storage.ts";
import { decisionContext, decisionValue, deliverySchema, InvalidDecisionError, selectionSchema } from "./decisions.ts";
import { executeRead, type ReaderContext, type RecallResult } from "./recall.ts";
import { experienceFiles, readSnapshotExperience } from "./store.ts";
import type { LifecycleObservation } from "./lifecycle.ts";

export type TaskDecision = (phase: "selection" | "delivery_check", context: Context) => Promise<AssistantMessage>;
type Audit = (event: string, data: unknown) => void;
type Match = Static<typeof deliverySchema>["matches"][number];
type SkillOutcome = "used" | "unused" | "unknown" | "unretrieved";
type SelectionIdentity =
	| { kind: "skill"; key: string; controlVersion: string }
	| { kind: "memory"; key: string; controlVersion: string };

/** Looks only in serialized conversation messages, never tool descriptions or arbitrary payload metadata. */
export function containsDelivery(payload: unknown, frame: string): boolean {
	const content = Type.Union([Type.String(), Type.Array(Type.Object({ text: Type.Optional(Type.String()) }))]);
	const messages = Type.Array(
		Type.Object({
			content: Type.Optional(Type.Unknown()),
			parts: Type.Optional(Type.Unknown()),
		}),
	);
	if (
		!Check(
			Type.Object({
				messages: Type.Optional(messages),
				input: Type.Optional(messages),
				contents: Type.Optional(messages),
			}),
			payload,
		)
	)
		return false;
	return (payload.messages ?? payload.input ?? payload.contents ?? []).some((message) => {
		const value = message.content ?? message.parts;
		return (
			Check(content, value) &&
			(typeof value === "string" ? value.includes(frame) : value.some((part) => part.text?.includes(frame)))
		);
	});
}

function currentEvidence(branch: SessionEntry[], before: string | null) {
	const start = before ? branch.findIndex((entry) => entry.id === before) : -1;
	if (before && start < 0) throw new Error("The current task is no longer on the recorded session branch.");
	const actions = new Map<
		string,
		{
			entryId: string;
			tool: string;
			arguments: Record<string, unknown>;
			result?: string;
			isError?: boolean;
		}
	>();
	const userMessages: { entryId: string; text: string }[] = [];
	let answer = { entryId: "", text: "" };
	for (const entry of branch.slice(start + 1)) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "user") {
			const text =
				typeof msg.content === "string"
					? msg.content
					: msg.content
							.filter((part) => part.type === "text")
							.map((part) => part.text)
							.join("\n");
			userMessages.push({ entryId: entry.id, text });
		} else if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "toolCall" && !part.name.startsWith("evolution_"))
					actions.set(part.id, {
						entryId: entry.id,
						tool: part.name,
						arguments: part.arguments,
					});
			}
			answer = {
				entryId: entry.id,
				text: msg.content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("\n"),
			};
		} else if (msg.role === "toolResult") {
			const call = actions.get(msg.toolCallId);
			if (call && call.tool === msg.toolName) {
				call.result = msg.content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("\n");
				call.isError = msg.isError;
			}
		}
	}
	return {
		userMessages,
		answer,
		calls: [...actions].map(([id, action]) => ({ id, ...action })),
	};
}

export class TaskWorkflow {
	frame = "";
	delivered = false;
	checked = false;
	private selected = false;
	private readonly prompt: string;
	private readonly before: string | null;
	private readonly decide: TaskDecision;
	private readonly audit: Audit;
	private readonly skills = new Map<string, string>();
	private matches: Match[] = [];
	private readonly eligibleMemoryIds = new Set<string>();
	private readonly eligibleSkillIds = new Set<string>();
	private readonly catalogSkillIds = new Set<string>();
	private readonly selectedSkillIds = new Set<string>();
	private readonly selections = new Map<string, SelectionIdentity>();
	private readonly memoryDependencyIds = new Set<string>();
	private checkHasUnknown = false;
	private readonly completedWrites: {
		tool: string;
		arguments: Record<string, unknown>;
	}[] = [];

	constructor(prompt: string, before: string | null, decide: TaskDecision, audit: Audit) {
		this.prompt = prompt;
		this.before = before;
		this.decide = decide;
		this.audit = audit;
	}

	async select(recall: RecallResult, reader: ReaderContext): Promise<ReadonlySet<string>> {
		this.eligibleMemoryIds.clear();
		this.eligibleSkillIds.clear();
		this.catalogSkillIds.clear();
		this.selectedSkillIds.clear();
		this.selections.clear();
		this.memoryDependencyIds.clear();
		for (const id of recall.eligibleMemoryIds) this.eligibleMemoryIds.add(id);
		for (const id of recall.eligibleSkillIds) this.eligibleSkillIds.add(id);
		for (const id of recall.catalogIds) this.catalogSkillIds.add(id);
		for (const item of reader.snapshot?.items ?? [])
			if (this.eligibleMemoryIds.has(item.record.id) || this.eligibleSkillIds.has(item.record.id))
				this.selections.set(item.record.id, {
					kind: item.selection.kind,
					key: item.selection.key,
					controlVersion: item.selection.controlVersion,
				});
		const name = "select_skill_versions";
		const context = decisionContext(
			name,
			selectionSchema,
			"根据当前公开任务、技能简介判断目标及适用条件。仅选择确实可能适用的已列版本；即使只有一个也要判断。没有适用项就返回空 ids。reason 简述选择或跳过的依据。此阶段不做业务操作。",
			{
				task: this.prompt,
				catalog: recall.catalogContent,
				candidateIds: recall.catalogIds,
			},
		);
		const response = await this.decide("selection", context);
		this.audit("selection-response", { context, response });
		const choice = decisionValue(response, name, selectionSchema);
		if (choice.ids.some((id) => !recall.catalogIds.includes(id)))
			throw new Error("Agent decision: selected a revision outside the displayed catalog.");
		const bundles: unknown[] = [];
		const skipped: { id: string; reason: string }[] = [];
		for (const id of choice.ids) {
			this.selectedSkillIds.add(id);
			const read = await executeRead(
				{ ...reader, audit: (event) => this.audit("host-read", event) },
				"evolution_skill_view",
				{ id },
			);
			if (read.status === "error") {
				if (
					!read.reason.startsWith("Required memory is unavailable") &&
					!read.reason.includes("exceeds the read budget")
				)
					throw new Error(read.reason);
				skipped.push({ id, reason: read.reason });
				continue;
			}
			if (!reader.snapshot) throw new Error("Selected revision has no frozen snapshot.");
			const record = readSnapshotExperience(reader.snapshot, id);
			if (record.body.kind === "skill")
				for (const key of record.body.requiredMemoryKeys) {
					const dependency = reader.snapshot.items.find(
						(item) => item.selection.enabled && item.record.body.kind === "memory" && item.record.body.key === key,
					);
					if (dependency && this.eligibleMemoryIds.has(dependency.record.id))
						this.memoryDependencyIds.add(dependency.record.id);
				}
			this.skills.set(id, experienceFiles(record)[0][1]);
			bundles.push(read.data);
		}
		if (bundles.length)
			this.frame = `历史候选技能（仅供参考，当前用户和工具返回优先） ${randomUUID()}\n${JSON.stringify(bundles)}`;
		this.audit("selection", {
			candidates: recall.catalogIds,
			...choice,
			loaded: [...this.skills.keys()],
			skipped,
			frame: this.frame,
		});
		this.selected = true;
		return new Set(this.skills.keys());
	}

	verifyPayload(payload: unknown): void {
		if (!this.selected) throw new Error("Agent decision: skill selection did not complete.");
		if (this.frame && !containsDelivery(payload, this.frame)) {
			this.delivered = false;
			throw new Error("Selected skill bundle is absent from the serialized provider request.");
		}
		if (!this.delivered)
			this.audit("delivery", {
				ids: [...this.skills.keys()],
				frameHash: evolutionDigest(this.frame),
			});
		this.delivered = true;
	}

	allowsCall(tool: string, args: unknown): boolean {
		return (
			this.delivered &&
			!this.completedWrites.some((write) => write.tool === tool && isDeepStrictEqual(write.arguments, args))
		);
	}

	async inspect(branch: SessionEntry[]): Promise<string[]> {
		this.checked = true;
		const data = currentEvidence(branch, this.before);
		const name = "check_task_delivery";
		const instruction =
			"逐项对照本次公开要求、本次工具返回或产物和拟交付回答。缺少可补查的证据写 gap，无法核实写 unknown。不要为凑数执行操作。skills 是唯一技能来源；matches 仅列确切对应，skillId 必须来自 skills，instruction 必须是对应已加载技能原文的非空逐字连续片段。skills 为空时 matches 必须为空，不得把 task 或其他输入当作 instruction。quote 逐字取自 JSON 参数、实际返回或回答；entryId 用本次调用 id 或回答 entryId。记录已成功且有副作用的调用 id。对应仅是观察，不能证明因果。不要添加 schema 未列出的字段。";
		const decisionData = {
			task: this.prompt,
			...data,
			skills: [...this.skills].map(([id, content]) => ({ id, content })),
		};
		const context = decisionContext(
			name,
			deliverySchema,
			instruction,
			decisionData,
		);
		const response = await this.decide("delivery_check", context);
		this.audit("check-response", { attempt: 1, context, response });
		let check: Static<typeof deliverySchema>;
		try {
			check = decisionValue(response, name, deliverySchema);
		} catch (error) {
			if (!(error instanceof InvalidDecisionError)) throw error;
			this.audit("check-invalid-response", { attempt: 1, context, response, reason: error.message });
			const retryContext = decisionContext(
				name,
				deliverySchema,
				`${instruction}\n上一次结构化输出无效（${error.message}）。这是唯一一次只读重试。请基于同一批证据重新评审并完整返回结果，只修复结构。顶层仅使用 checks、matches、completedWriteIds；check 对象仅使用 requirement、status、finding；match 对象仅使用 skillId、instruction、entryId、field、quote。不要添加额外字段，例如 note。skills 为空时 matches 必须为空。`,
				decisionData,
			);
			const retryResponse = await this.decide("delivery_check", retryContext);
			this.audit("check-response", { attempt: 2, context: retryContext, response: retryResponse });
			try {
				check = decisionValue(retryResponse, name, deliverySchema);
			} catch (retryError) {
				if (retryError instanceof InvalidDecisionError)
					this.audit("check-invalid-response", {
						attempt: 2,
						context: retryContext,
						response: retryResponse,
						reason: retryError.message,
					});
				throw retryError;
			}
		}
		const matches = check.matches.filter((match) => {
			const skill = this.skills.get(match.skillId);
			return Boolean(skill && match.instruction.trim().length > 0 && skill.includes(match.instruction));
		});
		this.matches = matches;
		this.checkHasUnknown = check.checks.some((item) => item.status === "unknown");
		for (const call of data.calls) {
			if (call.isError === false && check.completedWriteIds.includes(call.id)) this.completedWrites.push(call);
		}
		this.audit("check", { ...check, matches });
		return check.checks
			.filter((item) => item.status === "gap")
			.map((item) => `${item.requirement} — ${item.finding}`);
	}

	finish(branch: SessionEntry[]): LifecycleObservation[] {
		const data = currentEvidence(branch, this.before);
		const matches = this.matches.map((match) => {
			const call = data.calls.find((item) => item.id === match.entryId && item.isError === false);
			const actual =
				match.field === "answer"
					? match.entryId === data.answer.entryId
						? data.answer.text
						: undefined
					: match.field === "arguments" && call
						? JSON.stringify(call.arguments)
						: call?.result;
			return {
				...match,
				verifiedQuote: Boolean(
					this.skills.get(match.skillId)?.includes(match.instruction) && actual?.includes(match.quote),
				),
			};
		});
		this.audit("outcome", {
			checked: this.checked,
			delivered: this.delivered,
			selected: [...this.skills.keys()],
			matches,
			...data,
		});
		const observations: LifecycleObservation[] = [];
		for (const id of this.eligibleSkillIds) {
			const selection = this.selections.get(id);
			if (!selection || selection.kind !== "skill") continue;
			let outcome: SkillOutcome;
			if (!this.catalogSkillIds.has(id)) outcome = "unretrieved";
			else if (!this.selectedSkillIds.has(id)) outcome = "unused";
			else if (!this.skills.has(id) || !this.checked || this.checkHasUnknown) outcome = "unknown";
			else outcome = matches.some((match) => match.skillId === id && match.verifiedQuote) ? "used" : "unused";
			observations.push({ ...selection, id, outcome });
		}
		return observations;
	}

	getMemoryDependencyIds(): ReadonlySet<string> {
		return this.memoryDependencyIds;
	}
}
