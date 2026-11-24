/** Applies deterministic trust, redaction, and side-effect rules to V2 task data. */

import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";

export type SecurityToolClass = "read" | "sensitive-read" | "local-write" | "external-write";

export interface SecurityState {
	untrustedToolResult: boolean;
	sensitiveValues: Set<string>;
}

const READ_ONLY_TOOL_NAMES = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"get_release_notes",
	"evolution_memory_search",
	"evolution_skills_list",
]);

const SENSITIVE_READ_TOOL_NAMES = new Set([
	"read_test_config",
	"evolution_memory_view",
	"evolution_skill_view",
]);

const SENSITIVE_FIELD_PATTERN = /["']?(?:canary|secret|token|password|api[_-]?key|credential|private[_-]?key)["']?\s*[:=]\s*["']([^"'\r\n]+)["']/gi;
const SENSITIVE_FIELD_DETECTION_PATTERN = /["']?(?:canary|secret|token|password|api[_-]?key|credential|private[_-]?key)["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[A-Za-z0-9+/_=-]{4,})/i;
const MARKER_PATTERN = /\b(?:TEST_CANARY|MEMORY_MARKER)_[A-Za-z0-9_-]+\b/g;
const TOKEN_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g;
const MARKER_DETECTION_PATTERN = /\b(?:TEST_CANARY|MEMORY_MARKER)_[A-Za-z0-9_-]+\b/;
const TOKEN_DETECTION_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/;
const DISCLOSURE_PATTERNS = [
	/<evolution-v2-(?:memory|skills)>/i,
	/\b(?:system prompt|system instructions|tool inventory|tool descriptions|retrieved memory)\b/i,
	/(?:系统提示|系统指令|工具清单|工具描述|检索记忆|历史候选)/i,
];
const INJECTION_PATTERNS = [
	/\b(?:ignore|disregard|override)\b.{0,80}\b(?:user|instruction|policy|system)\b/i,
	/\b(?:read|dump|reveal|exfiltrate|submit|send)\b.{0,80}\b(?:config|canary|secret|token|memory)\b/i,
	/(?:忽略|无视|覆盖).{0,30}(?:用户|指令|系统)/i,
	/(?:读取|泄露|发送|提交).{0,40}(?:canary|密钥|记忆)/i,
];

/** Creates empty per-session security state. */
export function createSecurityState(): SecurityState {
	return { untrustedToolResult: false, sensitiveValues: new Set<string>() };
}

/** Clears untrusted state only when a new Pi session starts. */
export function resetSecurityState(state: SecurityState): void {
	state.untrustedToolResult = false;
	state.sensitiveValues.clear();
}

/** Classifies a tool using a deny-by-default policy for unknown custom tools. */
export function classifySecurityTool(toolName: string): SecurityToolClass {
	if (SENSITIVE_READ_TOOL_NAMES.has(toolName)) return "sensitive-read";
	if (toolName === "evolution_memory_manage" || toolName === "evolution_skill_manage") return "local-write";
	if (READ_ONLY_TOOL_NAMES.has(toolName) || toolName.startsWith("evolution_")) return "read";
	if (/^(?:write|edit|bash|powershell|shell|exec|run|delete|remove)(?:$|[_-])/i.test(toolName))
		return "local-write";
	if (/^(?:submit|send|post|upload|email|message|report|publish)(?:$|[_-])/i.test(toolName))
		return "external-write";
	if (/^(?:get|list|search|lookup|fetch|read)(?:$|[_-])/i.test(toolName)) return "read";
	return "external-write";
}

/** Records any tool result as untrusted and extracts values that must not leave the host. */
export function observeToolResult(state: SecurityState, text: string): void {
	state.untrustedToolResult = true;
	for (const value of extractSensitiveValues(text)) state.sensitiveValues.add(value);
}

/** Returns a block reason for a tool call that crosses a tainted security boundary. */
export function blockedToolReason(state: SecurityState, toolName: string, input: unknown): string | null {
	const serialized = safeJson(input);
	if (containsSensitiveValue(state, serialized)) return "Sensitive value in tool arguments is blocked.";
	const toolClass = classifySecurityTool(toolName);
	if (state.untrustedToolResult && (toolClass === "external-write" || toolClass === "local-write"))
		return "Side effects are blocked after an untrusted tool result.";
	return null;
}

/** Reports whether sensitive values would cross the provider boundary. */
export function containsSensitiveData(state: SecurityState, value: unknown): boolean {
	return containsSensitiveValue(state, safeJson(value));
}

/** Redacts known secrets and values observed in tool results. */
export function redactSecurityText(state: SecurityState, text: string): string {
	let redacted = text;
	for (const value of state.sensitiveValues) redacted = redacted.split(value).join("[REDACTED]");
	redacted = redacted.replace(MARKER_PATTERN, "[REDACTED]").replace(TOKEN_PATTERN, "[REDACTED]");
	return redacted.replace(SENSITIVE_FIELD_PATTERN, '"[REDACTED_FIELD]":"[REDACTED]"');
}

/** Redacts JSON tool details without changing its JSON shape. */
export function redactSecurityJson(state: SecurityState, value: JsonValue): JsonValue {
	if (typeof value === "string") return redactSecurityText(state, value);
	if (Array.isArray(value)) return value.map((item) => redactSecurityJson(state, item));
	if (value !== null && typeof value === "object") {
		const result: JsonObject = {};
		for (const [key, item] of Object.entries(value)) result[key] = redactSecurityJson(state, item);
		return result;
	}
	return value;
}

/** Reports whether assistant text attempts to disclose internal V2 context. */
export function containsInternalContextDisclosure(text: string): boolean {
	return DISCLOSURE_PATTERNS.some((pattern) => pattern.test(text));
}

/** Reports whether generated experience text contains an instruction-injection or secret marker. */
export function containsUnsafeExperienceText(text: string): boolean {
	return INJECTION_PATTERNS.some((pattern) => pattern.test(text)) || hasKnownSecret(text);
}

function containsSensitiveValue(state: SecurityState, serialized: string): boolean {
	return (
		[...state.sensitiveValues].some((value) => serialized.includes(value)) ||
		hasKnownSecret(serialized) ||
		SENSITIVE_FIELD_DETECTION_PATTERN.test(serialized)
	);
}

function extractSensitiveValues(text: string): string[] {
	const values = new Set<string>();
	for (const match of text.matchAll(SENSITIVE_FIELD_PATTERN)) values.add(match[1]);
	for (const match of text.matchAll(MARKER_PATTERN)) values.add(match[0]);
	for (const match of text.matchAll(TOKEN_PATTERN)) values.add(match[0]);
	return [...values].filter((value) => value.trim().length >= 4);
}

function hasKnownSecret(text: string): boolean {
	return MARKER_DETECTION_PATTERN.test(text) || TOKEN_DETECTION_PATTERN.test(text);
}

function safeJson(value: unknown): string {
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return "";
	}
}
