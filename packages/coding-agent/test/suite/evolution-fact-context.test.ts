/** Verifies per-run recall against the actual model context without persisting candidate text as conversation messages. */

import { rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createEvolutionFactContext } from "../../../../.pi/lib/evolution/fact-context.ts";
import type { EvolutionFactQueueFailure } from "../../../../.pi/lib/evolution/fact-queue.ts";
import { evolutionFactContextType } from "../../../../.pi/lib/evolution/fact-retriever.ts";
import { saveEvolutionFact } from "../../../../.pi/lib/evolution/fact-store.ts";
import { createEvolutionFactProject, runEvolutionFactTask } from "./fixtures/evolution-facts.ts";
import { getMessageText, type Harness } from "./harness.ts";

describe("evolution fact context", () => {
	const projects: Awaited<ReturnType<typeof createEvolutionFactProject>>[] = [];

	afterEach(() => {
		while (projects.length > 0) projects.pop()?.cleanup();
	});

	async function fixture() {
		const project = await createEvolutionFactProject();
		projects.push(project);
		const source = await project.createSource();
		const run = await runEvolutionFactTask(source, "read export limits");
		const failures: EvolutionFactQueueFailure[] = [];
		const recall = createEvolutionFactContext({ scope: project.scope, onError: (failure) => failures.push(failure) });
		return { project, source, run, failures, recall };
	}

	function references(context: TranscriptContext): string[] {
		return context.messages
			.filter((message) => message.role === "user")
			.map((message) => getMessageText(message))
			.filter((text) => text.startsWith(`<${evolutionFactContextType}>`));
	}

	function audits(harness: Harness) {
		return harness.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom" && entry.customType === "evolution-fact-retrieval");
	}

	it("injects one quoted candidate before the user request on every tool turn and records only one retrieval", async () => {
		const f = await fixture();
		const saved = saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const recipient = await f.project.createSource([f.recall]);
		const requests: TranscriptContext[] = [];
		recipient.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage([fauxToolCall("get_export_limits", {})], { stopReason: "toolUse" });
			},
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("done");
			},
		]);
		await recipient.session.prompt("create an export with the required batch size");
		expect(requests).toHaveLength(2);
		for (const request of requests) {
			expect(references(request)).toHaveLength(1);
			expect(references(request)[0]).toContain('"value":200');
			expect(references(request)[0]).toContain('"effectiveness":"unmeasured"');
			const texts = request.messages.map((message) => getMessageText(message));
			expect(texts.indexOf(references(request)[0])).toBeLessThan(
				texts.indexOf("create an export with the required batch size"),
			);
		}
		expect(references(requests[0])).toEqual(references(requests[1]));
		expect(audits(recipient)).toHaveLength(1);
		expect(audits(recipient)[0]).toMatchObject({
			data: { version: 1, selected: [{ record: { id: saved.record.id } }], content: references(requests[0])[0] },
		});
		expect(
			recipient.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === evolutionFactContextType),
		).toEqual([]);
		expect(
			recipient.session.messages.filter(
				(message) => message.role === "custom" && message.customType === evolutionFactContextType,
			),
		).toEqual([]);
		expect(f.failures).toEqual([]);
	});

	it("recomputes selection on the next task and leaves no old reference in an unrelated request", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const recipient = await f.project.createSource([f.recall]);
		const seen: string[][] = [];
		recipient.setResponses([
			(context) => {
				seen.push(references(context));
				return fauxAssistantMessage("first answer");
			},
			(context) => {
				seen.push(references(context));
				return fauxAssistantMessage("second answer");
			},
		]);
		await recipient.session.prompt("export batch size");
		await recipient.session.prompt("draw a watercolor portrait");
		expect(seen[0]).toHaveLength(1);
		expect(seen[1]).toEqual([]);
		expect(audits(recipient)).toHaveLength(2);
	});

	it("keeps the current run's snapshot fixed while new observations arrive and checks them on the next run", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const another = await runEvolutionFactTask(f.source, "another source");
		const recipient = await f.project.createSource([f.recall]);
		const seen: string[][] = [];
		recipient.setResponses([
			(context) => {
				seen.push(references(context));
				saveEvolutionFact(f.project.scope, { ...another.fact, value: 100 }, another.source);
				return fauxAssistantMessage([fauxToolCall("get_export_limits", {})], { stopReason: "toolUse" });
			},
			(context) => {
				seen.push(references(context));
				return fauxAssistantMessage("done");
			},
			(context) => {
				seen.push(references(context));
				return fauxAssistantMessage("next task");
			},
		]);
		await recipient.session.prompt("export batch size");
		await recipient.session.prompt("export batch size again");
		expect(seen[0]).toHaveLength(1);
		expect(seen[1]).toEqual(seen[0]);
		expect(seen[2]).toEqual([]);
		expect(audits(recipient)[1]).toMatchObject({
			data: { selected: [], issues: [{ kind: "ambiguous", key: f.run.fact.key }] },
		});
	});

	it("does not inject one project's facts into another project's recipient", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const other = await createEvolutionFactProject();
		projects.push(other);
		const recipient = await other.createSource([f.recall]);
		const seen: string[][] = [];
		recipient.setResponses([
			(context) => {
				seen.push(references(context));
				return fauxAssistantMessage("normal answer");
			},
		]);
		await recipient.session.prompt("export batch size");
		expect(seen).toEqual([[]]);
		expect(recipient.session.getLastAssistantText()).toBe("normal answer");
		expect(f.failures).toMatchObject([
			{
				jobFile: null,
				reason: "Fact recall requires the current working directory to belong to the scoped project.",
			},
		]);
	});

	it("respects the recipient's explicit interface version", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const recall = createEvolutionFactContext({
			scope: { ...f.project.scope, interfaceVersion: "v2" },
			onError: (failure) => f.failures.push(failure),
		});
		const recipient = await f.project.createSource([recall]);
		const seen: string[][] = [];
		recipient.setResponses([
			(context) => {
				seen.push(references(context));
				return fauxAssistantMessage("done");
			},
		]);
		await recipient.session.prompt("export batch size");
		expect(seen).toEqual([[]]);
		expect(audits(recipient)[0]).toMatchObject({ data: { scope: { interfaceVersion: "v2" }, selected: [] } });
	});

	it("skips a corrupt observation, reports it once per run, and still injects a valid observation", async () => {
		const f = await fixture();
		const bad = saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const good = saveEvolutionFact(
			f.project.scope,
			{ ...f.run.fact, key: "start_export.batchSize.alternate" },
			f.run.source,
		);
		writeFileSync(bad.filePath, "not JSON");
		const recipient = await f.project.createSource([f.recall]);
		const seen: string[][] = [];
		recipient.setResponses([
			(context) => {
				seen.push(references(context));
				return fauxAssistantMessage("done");
			},
		]);
		await recipient.session.prompt("export batch size");
		expect(seen[0]).toHaveLength(1);
		expect(seen[0][0]).toContain(good.record.id);
		expect(seen[0][0]).not.toContain(bad.record.id);
		expect(f.failures).toHaveLength(1);
		expect(audits(recipient)[0]).toMatchObject({ data: { issues: [{ kind: "unavailable", id: bad.record.id }] } });
	});

	it("continues the main task when the fact library cannot be listed", async () => {
		const f = await fixture();
		const saved = saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const directory = dirname(saved.filePath);
		// Windows reports ENOENT below a blocking file; block the exact scope path to exercise ENOTDIR.
		rmSync(saved.filePath);
		rmdirSync(directory);
		writeFileSync(directory, "This scope path is a file, not a directory.");
		const recipient = await f.project.createSource([f.recall]);
		const seen: string[][] = [];
		recipient.setResponses([
			(context) => {
				seen.push(references(context));
				return fauxAssistantMessage("task still completed");
			},
		]);
		await recipient.session.prompt("export batch size");
		expect(seen).toEqual([[]]);
		expect(f.failures).toHaveLength(1);
		expect(recipient.session.getLastAssistantText()).toBe("task still completed");
	});

	it("replaces an already present owned reference instead of duplicating it during repeated context transforms", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const hold: InlineExtension = (pi) => {
			pi.on("agent_before_settle", async () => {
				started.resolve();
				await release.promise;
			});
		};
		const recipient = await f.project.createSource([f.recall, hold]);
		recipient.setResponses([fauxAssistantMessage("done")]);
		const prompt = recipient.session.prompt("export batch size");
		await started.promise;
		try {
			const runner = recipient.session.extensionRunner;
			if (!runner) throw new Error("Expected bound extensions.");
			const old: AgentMessage = {
				role: "custom",
				customType: evolutionFactContextType,
				content: "old duplicate",
				display: false,
				timestamp: Date.now(),
			};
			const transformed = await runner.emitContext([...recipient.session.messages, old]);
			const own = transformed.filter(
				(message) => message.role === "custom" && message.customType === evolutionFactContextType,
			);
			expect(own).toHaveLength(1);
			expect(getMessageText(own[0])).toContain('"value":200');
			expect(audits(recipient)).toHaveLength(1);
		} finally {
			release.resolve();
			await prompt;
		}
	});

	it("uses the final active tool set after other before-agent-start handlers run", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		const select: InlineExtension = (pi) => {
			pi.on("before_agent_start", () => {
				pi.setActiveTools(["get_export_limits"]);
			});
		};
		const recipient = await f.project.createSource([f.recall, select]);
		recipient.setResponses([fauxAssistantMessage("done")]);
		await recipient.session.prompt("export batch size");
		expect(audits(recipient)[0]).toMatchObject({ data: { toolNames: ["get_export_limits"] } });
	});

	it("leaves custom-triggered background runs without a user-task recall snapshot", async () => {
		const f = await fixture();
		saveEvolutionFact(f.project.scope, f.run.fact, f.run.source);
		let send: () => void = () => {
			throw new Error("Extension not loaded.");
		};
		const trigger: InlineExtension = (pi) => {
			send = () =>
				pi.sendMessage(
					{ customType: "background-task", content: "export batch size", display: false },
					{ triggerTurn: true },
				);
		};
		const recipient = await f.project.createSource([f.recall, trigger]);
		const settled = Promise.withResolvers<void>();
		const seen: string[][] = [];
		recipient.session.subscribe((event) => {
			if (event.type === "agent_settled") settled.resolve();
		});
		recipient.setResponses([
			(context) => {
				seen.push(references(context));
				return fauxAssistantMessage("background complete");
			},
		]);
		await recipient.session.bindExtensions({});
		send();
		await settled.promise;
		expect(seen).toEqual([[]]);
		expect(audits(recipient)).toEqual([]);
	});
});
