/** Builds reflection evidence from one run on a persisted session branch. */

import type { AssistantMessage, Tool, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { CustomEntry, SessionManager } from "@earendil-works/pi-coding-agent";

interface ReflectionToolStep {
	callEntryId: string;
	call: ToolCall;
	declaration: Tool | null;
	result: { entryId: string; message: ToolResultMessage } | null;
}

export interface RunReflectionInput {
	taskMessages: { entryId: string; message: UserMessage }[];
	steps: ReflectionToolStep[];
	finalResponse: { entryId: string; message: AssistantMessage } | null;
	summary: CustomEntry;
	taskVerdict: { status: "unverified" };
}

/** Collects a selected run's messages and paired calls without inferring task success. */
export function buildRunReflectionInput(
	sessionManager: SessionManager,
	beforeRunEntryId: string | null,
	summaryEntryId: string,
): RunReflectionInput {
	const branch = sessionManager.getBranch(summaryEntryId);
	const summary = branch.at(-1);
	// Persisted session IDs select the evidence; an unrelated boundary would silently mix runs.
	if (summary?.type !== "custom" || summary.customType !== "evolution-run") {
		throw new Error("Reflection input must end at an evolution-run summary.");
	}
	const boundaryIndex = beforeRunEntryId === null ? -1 : branch.findIndex((entry) => entry.id === beforeRunEntryId);
	if (beforeRunEntryId !== null && boundaryIndex === -1) {
		throw new Error("The run boundary is not on the selected summary's session branch.");
	}

	const input: RunReflectionInput = {
		taskMessages: [],
		steps: [],
		finalResponse: null,
		summary,
		taskVerdict: { status: "unverified" },
	};
	const tools = new Map<string, Tool>();
	const stepsById = new Map<string, ReflectionToolStep>();
	for (const [index, entry] of branch.entries()) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		// Later runs can inherit declarations without adding another toolsAdded message.
		if (message.role === "system") {
			for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
			for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
		}
		if (index <= boundaryIndex) continue;

		switch (message.role) {
			case "user":
				input.taskMessages.push({ entryId: entry.id, message });
				break;
			case "assistant":
				input.finalResponse = { entryId: entry.id, message };
				for (const part of message.content) {
					if (part.type !== "toolCall") continue;
					const step: ReflectionToolStep = {
						callEntryId: entry.id,
						call: part,
						declaration: tools.get(part.name) ?? null,
						result: null,
					};
					input.steps.push(step);
					stepsById.set(part.id, step);
				}
				break;
			case "toolResult": {
				const step = stepsById.get(message.toolCallId);
				if (step) step.result = { entryId: entry.id, message };
				break;
			}
		}
	}
	return input;
}
