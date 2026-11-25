/** Reads V2 project configuration and derives the full task-plus-reader interface identity. */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { EvolutionFactScope } from "../evolution/fact-store.ts";
import { evolutionDigest, publishEvolutionJSON } from "../evolution/storage.ts";
import { defaultHybridSettings, retrievalSettingsSchema } from "./embedding-types.ts";
import { createReaderTools } from "./recall.ts";
import { experienceRetirement, experienceRetirementSchema, recallBudget, reviewedWorkflow, text } from "./types.ts";

export const projectSchema = Type.Object(
	{
		version: Type.Literal(2),
		workflow: Type.Optional(Type.Literal(reviewedWorkflow)),
		learningEnabled: Type.Boolean(),
		recallEnabled: Type.Boolean(),
		retirement: Type.Optional(experienceRetirementSchema),
		retrieval: Type.Optional(retrievalSettingsSchema),
		environment: text,
		learningModel: Type.Union([
			Type.Literal("current"),
			Type.Object({ provider: text, id: text }, { additionalProperties: false }),
		]),
		recallBudget: Type.Object(
			{
				memoryItems: Type.Integer({ minimum: 0 }),
				catalogItems: Type.Integer({ minimum: 0 }),
				memoryChars: Type.Integer({ minimum: 0 }),
				catalogChars: Type.Integer({ minimum: 0 }),
				readChars: Type.Integer({ minimum: 1 }),
			},
			{ additionalProperties: false },
		),
	},
	{ additionalProperties: false },
);
export type V2ProjectConfig = Static<typeof projectSchema>;
export interface V2Project {
	projectRoot: string;
	configFile: string;
	config: V2ProjectConfig;
}

/** Finds V2 without treating a retired V1 configuration as a memory migration request or crossing a Git root. */
export function readV2Project(cwd: string): V2Project | null {
	let directory = realpathSync.native(resolve(cwd));
	while (true) {
		const configFile = join(directory, ".pi", "evolution.json");
		if (existsSync(configFile)) {
			const decoded: unknown = JSON.parse(readFileSync(configFile, "utf8"));
			if (Check(Type.Object({ version: Type.Literal(1) }), decoded)) return null;
			if (!Check(projectSchema, decoded) || decoded.environment !== decoded.environment.trim())
				throw new Error("Invalid V2 .pi/evolution.json configuration.");
			return { projectRoot: directory, configFile, config: decoded };
		}
		const parent = dirname(directory);
		if (parent === directory || existsSync(join(directory, ".git"))) return null;
		directory = parent;
	}
}

/** Initializes enabled V2 defaults while retaining an immutable copy of any previous project configuration. */
export function initializeV2Project(cwd: string): V2Project {
	const projectRoot = realpathSync.native(resolve(cwd));
	const existing = readV2Project(projectRoot);
	if (existing?.projectRoot === projectRoot) return existing;
	const configFile = join(projectRoot, ".pi", "evolution.json");
	if (existsSync(configFile)) {
		const bytes = readFileSync(configFile, "utf8");
		publishEvolutionJSON(
			join(projectRoot, ".pi", "evolution-v2", "config-backups", `${evolutionDigest(bytes)}.json`),
			{ configFile, bytes, savedAt: new Date().toISOString() },
		);
	}
	const project: V2Project = {
		projectRoot,
		configFile,
		config: {
			version: 2,
			workflow: reviewedWorkflow,
			learningEnabled: true,
			recallEnabled: true,
			retirement: { ...experienceRetirement },
			retrieval: defaultHybridSettings(
				1 / 6.7118,
				"2026-11-18 中国外汇交易中心人民币汇率中间价：1 USD = 6.7118 CNY；固定预算折算，非结算汇率，不自动刷新。https://www.chinamoney.com.cn/chinese/bkccpr/index.html?tab=2",
			),
			environment: "local-workspace",
			learningModel: { provider: "deepseek", id: "deepseek-flash" },
			recallBudget: { ...recallBudget },
		},
	};
	writeV2Project(project, project.config);
	return project;
}

/** Writes flags separately so freezing learning never disables experience recall. */
export function writeV2Project(project: V2Project, config: V2ProjectConfig): void {
	mkdirSync(dirname(project.configFile), { recursive: true });
	const temporary = `${project.configFile}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, {
			encoding: "utf8",
			flag: "wx",
		});
		renameSync(temporary, project.configFile);
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** Includes the same four read interfaces in every V2 group instead of removing interfaces to force a match. */
export function resolveV2Scope(
	project: Pick<V2Project, "projectRoot" | "config">,
	taskTools: Pick<ToolInfo, "name" | "description" | "parameters">[],
): EvolutionFactScope {
	const auxiliary = createReaderTools(() => {
		throw new Error("Interface description has no live reader.");
	});
	const interfaces = [...taskTools, ...auxiliary]
		.map(({ name, description, parameters }) => ({
			name,
			description,
			parameters,
		}))
		.sort((a, b) => a.name.localeCompare(b.name));
	if (new Set(interfaces.map((tool) => tool.name)).size !== interfaces.length)
		throw new Error("A task tool collides with a V2 read interface.");
	return {
		projectRoot: realpathSync.native(project.projectRoot),
		providerId: "pi-tools",
		serviceId: project.config.environment,
		interfaceVersion: `tools-v2:${evolutionDigest(interfaces)}`,
	};
}
