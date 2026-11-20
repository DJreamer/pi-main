/** Checks the multi-turn adapter's native public messages and one complete review boundary with a faux provider. */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { buildEvidenceCatalog } from "../../../../.pi/lib/evolution-v2/evidence.ts";
import { createDialogueSource, runDialogue } from "../../../../scripts/claw-eval/dialogue.ts";
import { createEvolutionFactProject } from "./fixtures/evolution-facts.ts";
import { getMessageText } from "./harness.ts";

describe("public multi-turn learning source", () => {
	it("keeps a real follow-up in the same native conversation and ends the source once", async () => {
		const project = await createEvolutionFactProject();
		try {
			const source = createDialogueSource();
			const h = await project.createSource([source.extension]);
			const before = h.sessionManager.getLeafId();
			h.setResponses([
				fauxAssistantMessage("还剩多少年？"),
				(context) => {
					expect(context.messages.map(getMessageText).join("\n")).toContain("[user_agent]\n还剩十年。");
					return fauxAssistantMessage("我按十年计算。");
				},
			]);
			const turns: string[] = [];
			await runDialogue(
				"想提前还款。",
				8,
				async (prompt) => {
					await h.session.prompt(prompt);
					const last = h.sessionManager
						.getBranch()
						.findLast((e) => e.type === "message" && e.message.role === "assistant");
					if (last?.type !== "message" || last.message.role !== "assistant")
						throw new Error("Missing native answer.");
					return last.message;
				},
				async (round, answer) => {
					turns.push(answer);
					expect(
						h.sessionManager.getEntries().some((e) => e.type === "custom" && e.customType === "evolution-run"),
					).toBe(false);
					return round === 0 ? "还剩十年。" : null;
				},
			);
			expect(turns).toEqual(["还剩多少年？", "我按十年计算。"]);
			source.finish(false);
			expect(() => source.finish(false)).toThrow("exactly one");
			const summaries = h.sessionManager
				.getEntries()
				.filter((e) => e.type === "custom" && e.customType === "evolution-run");
			expect(summaries).toHaveLength(1);
			const file = h.sessionManager.getSessionFile();
			if (!file) throw new Error("Missing native session file.");
			const catalog = buildEvidenceCatalog(project.scope, {
				sessionId: h.sessionManager.getSessionId(),
				sessionFile: file,
				beforeRunEntryId: before,
				sourceSummaryEntryId: summaries[0].id,
			});
			expect(catalog.entries.map((e) => e.evidence.quote)).toEqual(["想提前还款。", "[user_agent]\n还剩十年。"]);
		} finally {
			project.cleanup();
		}
	});
});
