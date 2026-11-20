/** Resolves project-owned evolution configuration and separates tool interfaces and service environments. */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { EvolutionFactScope } from "./fact-store.ts";
import { evolutionDigest } from "./storage.ts";

const text = Type.String({ pattern: "\\S" });
export const evolutionProjectConfigSchema = Type.Object(
	{
		version: Type.Literal(1),
		enabled: Type.Boolean(),
		environment: text,
		learningModel: Type.Union([
			Type.Literal("current"),
			Type.Object({ provider: text, id: text }, { additionalProperties: false }),
		]),
	},
	{ additionalProperties: false },
);
export type EvolutionProjectConfig = Static<typeof evolutionProjectConfigSchema>;
export interface EvolutionConfiguredProject {
	projectRoot: string;
	configFile: string;
	config: EvolutionProjectConfig;
}

export function readEvolutionProject(cwd: string): EvolutionConfiguredProject | null {
	let directory = realpathSync.native(resolve(cwd));
	while (true) {
		const configFile = join(directory, ".pi", "evolution.json");
		if (existsSync(configFile)) {
			const decoded: unknown = JSON.parse(readFileSync(configFile, "utf8"));
			// Explicit V2 projects are owned by the versioned extension, never initialized as V1.
			if (Check(Type.Object({ version: Type.Literal(2) }), decoded)) return null;
			// Project-file boundary: model credentials and arbitrary executable configuration are never accepted here.
			if (!Check(evolutionProjectConfigSchema, decoded) || decoded.environment !== decoded.environment.trim())
				throw new Error("Invalid .pi/evolution.json configuration.");
			return { projectRoot: directory, configFile, config: decoded };
		}
		const parent = dirname(directory);
		if (parent === directory || existsSync(join(directory, ".git"))) return null;
		directory = parent;
	}
}

export function initializeEvolutionProject(cwd: string): EvolutionConfiguredProject {
	const projectRoot = realpathSync.native(resolve(cwd));
	const existing = readEvolutionProject(projectRoot);
	if (existing?.projectRoot === projectRoot) return existing;
	const project = {
		projectRoot,
		configFile: join(projectRoot, ".pi", "evolution.json"),
		config: { version: 1 as const, enabled: true, environment: "local-workspace", learningModel: "current" as const },
	};
	writeEvolutionProject(project, project.config);
	return project;
}

export function writeEvolutionProject(project: EvolutionConfiguredProject, config: EvolutionProjectConfig): void {
	mkdirSync(dirname(project.configFile), { recursive: true });
	const temporary = `${project.configFile}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
		renameSync(temporary, project.configFile);
	} finally {
		rmSync(temporary, { force: true });
	}
}

export function resolveEvolutionProjectScope(
	project: EvolutionConfiguredProject,
	tools: Pick<ToolInfo, "name" | "description" | "parameters">[],
): EvolutionFactScope {
	const interfaces = tools
		.map(({ name, description, parameters }) => ({ name, description, parameters }))
		.sort((left, right) => left.name.localeCompare(right.name));
	return {
		projectRoot: project.projectRoot,
		providerId: "pi-tools",
		serviceId: project.config.environment,
		interfaceVersion: `tools-v1:${evolutionDigest(interfaces)}`,
	};
}
