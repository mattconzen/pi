/**
 * Resolve configuration values that may be shell commands, environment variables, or literals.
 * Used by auth-storage.ts and model-registry.ts.
 */

import { performance } from "node:perf_hooks";
import { execSync, spawnSync } from "child_process";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "../utils/shell.ts";

// Cache for shell command results (persists for process lifetime)
const commandResultCache = new Map<string, string>();
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

type TemplatePart = { type: "literal"; value: string } | { type: "env"; name: string };

type ConfigValueReference = { type: "command"; config: string } | { type: "template"; parts: TemplatePart[] };

function appendLiteral(parts: TemplatePart[], value: string): void {
	if (!value) return;
	const previousPart = parts[parts.length - 1];
	if (previousPart?.type === "literal") {
		previousPart.value += value;
		return;
	}
	parts.push({ type: "literal", value });
}

function parseConfigValueTemplate(config: string): TemplatePart[] {
	const parts: TemplatePart[] = [];
	let index = 0;

	while (index < config.length) {
		const dollarIndex = config.indexOf("$", index);
		if (dollarIndex < 0) {
			appendLiteral(parts, config.slice(index));
			break;
		}

		appendLiteral(parts, config.slice(index, dollarIndex));
		const nextChar = config[dollarIndex + 1];

		if (nextChar === "$" || nextChar === "!") {
			appendLiteral(parts, nextChar);
			index = dollarIndex + 2;
			continue;
		}

		if (nextChar === "{") {
			const endIndex = config.indexOf("}", dollarIndex + 2);
			if (endIndex < 0) {
				appendLiteral(parts, "$");
				index = dollarIndex + 1;
				continue;
			}

			const name = config.slice(dollarIndex + 2, endIndex);
			if (ENV_VAR_NAME_RE.test(name)) {
				parts.push({ type: "env", name });
			} else {
				appendLiteral(parts, config.slice(dollarIndex, endIndex + 1));
			}
			index = endIndex + 1;
			continue;
		}

		const match = config.slice(dollarIndex + 1).match(ENV_VAR_NAME_PREFIX_RE);
		if (match) {
			parts.push({ type: "env", name: match[0] });
			index = dollarIndex + 1 + match[0].length;
			continue;
		}

		appendLiteral(parts, "$");
		index = dollarIndex + 1;
	}

	return parts;
}

function parseConfigValueReference(config: string): ConfigValueReference {
	if (config.startsWith("!")) {
		return { type: "command", config };
	}

	return { type: "template", parts: parseConfigValueTemplate(config) };
}

function resolveEnvConfigValue(name: string, env?: Record<string, string>): string | undefined {
	return env?.[name] || process.env[name] || undefined;
}

function getTemplateEnvVarNames(parts: TemplatePart[]): string[] {
	const names: string[] = [];
	for (const part of parts) {
		if (part.type !== "env" || names.includes(part.name)) continue;
		names.push(part.name);
	}
	return names;
}

function resolveTemplate(parts: TemplatePart[], env?: Record<string, string>): string | undefined {
	let resolved = "";
	for (const part of parts) {
		if (part.type === "literal") {
			resolved += part.value;
			continue;
		}
		const envValue = resolveEnvConfigValue(part.name, env);
		if (envValue === undefined) return undefined;
		resolved += envValue;
	}
	return resolved;
}

export function getConfigValueEnvVarName(config: string): string | undefined {
	const reference = parseConfigValueReference(config);
	if (reference.type !== "template") return undefined;
	return reference.parts.length === 1 && reference.parts[0]?.type === "env" ? reference.parts[0].name : undefined;
}

export function getConfigValueEnvVarNames(config: string): string[] {
	const reference = parseConfigValueReference(config);
	return reference.type === "template" ? getTemplateEnvVarNames(reference.parts) : [];
}

export function getMissingConfigValueEnvVarNames(config: string, env?: Record<string, string>): string[] {
	return getConfigValueEnvVarNames(config).filter((name) => resolveEnvConfigValue(name, env) === undefined);
}

export function isCommandConfigValue(config: string): boolean {
	return parseConfigValueReference(config).type === "command";
}

export function isConfigValueConfigured(config: string, env?: Record<string, string>): boolean {
	return getMissingConfigValueEnvVarNames(config, env).length === 0;
}

/**
 * Resolve a config value (API key, header value, etc.) to an actual value.
 * - If starts with "!", executes the rest as a shell command and uses stdout (cached)
 * - Interpolates "$ENV_VAR" or "${ENV_VAR}" references with the named environment variable
 * - In non-command values, "$$" escapes a literal "$" and "$!" escapes a literal "!"
 * - Otherwise treats the value as a literal
 */
export function resolveConfigValue(config: string, env?: Record<string, string>): string | undefined {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		return executeCommand(reference.config);
	}
	return resolveTemplate(reference.parts, env);
}

const COMMAND_TIMEOUT_MS = 10_000;
const COMMAND_MAX_ATTEMPTS = 2;

type CommandFailure =
	| { kind: "timeout" }
	| { kind: "failed"; exitCode: number | null; signaled: boolean }
	| { kind: "empty" };
type CommandAttempt = { kind: "value"; value: string } | CommandFailure;
type CommandResult = CommandAttempt & { attempts: number };

const COMMAND_FAILURE_CODES = {
	timeout: "CONFIG_VALUE_COMMAND_TIMEOUT",
	failed: "CONFIG_VALUE_COMMAND_FAILED",
	empty: "CONFIG_VALUE_COMMAND_EMPTY",
} as const;

/** A shell-backed value could not be resolved; no command, output, or raw cause is retained. */
export class ConfigValueCommandError extends Error {
	readonly code: (typeof COMMAND_FAILURE_CODES)[CommandFailure["kind"]];
	readonly attempts: number;

	constructor(description: string, failure: CommandFailure, attempts: number) {
		const code = COMMAND_FAILURE_CODES[failure.kind];
		let detail: string;
		switch (failure.kind) {
			case "timeout":
				detail = `credential command timed out after ${attempts} attempt${attempts === 1 ? "" : "s"}. Try again when the credential helper and network are available.`;
				break;
			case "empty":
				detail =
					"credential command returned empty output. Sign in to the credential helper if needed, then try again.";
				break;
			case "failed": {
				const status =
					failure.exitCode !== null ? ` (exit ${failure.exitCode})` : failure.signaled ? " (signal)" : "";
				detail = `credential command failed${status}. Sign in to the credential helper if needed, then try again.`;
				break;
			}
		}
		super(`[${code}] Failed to resolve ${description}: ${detail}`);
		this.name = "ConfigValueCommandError";
		this.code = code;
		this.attempts = attempts;
	}
}

function commandFailure(error: unknown): CommandFailure {
	// Node subprocess exceptions are the boundary; their message/output may contain secrets.
	if (typeof error === "object" && error !== null) {
		if ("code" in error && error.code === "ETIMEDOUT") return { kind: "timeout" };
		return {
			kind: "failed",
			exitCode:
				"status" in error && typeof error.status === "number" && Number.isInteger(error.status)
					? error.status
					: null,
			signaled: "signal" in error && error.signal !== null && error.signal !== undefined,
		};
	}
	return { kind: "failed", exitCode: null, signaled: false };
}

function executeWithConfiguredShell(command: string, timeout: number): CommandAttempt | { kind: "unavailable" } {
	let config: ReturnType<typeof getShellConfig>;
	try {
		config = getShellConfig();
	} catch {
		return { kind: "unavailable" };
	}
	const { shell, args, commandTransport } = config;
	const transport = commandTransport ?? "argv";
	const commandFromStdin = transport === "stdin";
	try {
		const result = spawnSync(shell, transport === "argv" ? [...args, command] : args, {
			encoding: "utf-8",
			env: transport === "env" ? { ...process.env, [SHELL_COMMAND_ENV_VAR]: command } : undefined,
			input: commandFromStdin ? command : undefined,
			timeout,
			killSignal: "SIGKILL",
			stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "ignore"],
			shell: false,
			windowsHide: true,
		});
		if (result.error) {
			if ((result.error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "unavailable" };
			return commandFailure(result.error);
		}
		if (result.status !== 0) return { kind: "failed", exitCode: result.status, signaled: result.signal !== null };
		const value = (result.stdout ?? "").trim();
		return value ? { kind: "value", value } : { kind: "empty" };
	} catch (error) {
		return commandFailure(error);
	}
}

function executeWithDefaultShell(command: string, timeout: number): CommandAttempt {
	try {
		const output = execSync(command, {
			encoding: "utf-8",
			timeout,
			killSignal: "SIGKILL",
			stdio: ["ignore", "pipe", "ignore"],
		});
		const value = output.trim();
		return value ? { kind: "value", value } : { kind: "empty" };
	} catch (error) {
		return commandFailure(error);
	}
}

function executeCommandUncached(commandConfig: string): CommandResult {
	const command = commandConfig.slice(1);
	const deadline = performance.now() + COMMAND_TIMEOUT_MS * COMMAND_MAX_ATTEMPTS;
	let result: CommandAttempt = { kind: "timeout" };
	let attempts = 0;
	while (attempts < COMMAND_MAX_ATTEMPTS) {
		const remaining = Math.ceil(deadline - performance.now());
		if (remaining <= 0) break;
		const timeout = Math.min(COMMAND_TIMEOUT_MS, remaining);
		attempts += 1;
		if (process.platform === "win32") {
			const configured = executeWithConfiguredShell(command, timeout);
			result = configured.kind === "unavailable" ? executeWithDefaultShell(command, timeout) : configured;
		} else {
			result = executeWithDefaultShell(command, timeout);
		}
		// Only command timeouts get a second refresh, before any provider request is sent.
		if (result.kind !== "timeout") break;
	}
	return { ...result, attempts };
}

function executeCommand(commandConfig: string): string | undefined {
	const cached = commandResultCache.get(commandConfig);
	if (cached !== undefined) return cached;

	const result = executeCommandUncached(commandConfig);
	if (result.kind !== "value") return undefined;
	commandResultCache.set(commandConfig, result.value);
	return result.value;
}

/**
 * Resolve all header values using the same resolution logic as API keys.
 */
export function resolveConfigValueUncached(config: string, env?: Record<string, string>): string | undefined {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		const result = executeCommandUncached(reference.config);
		return result.kind === "value" ? result.value : undefined;
	}
	return resolveTemplate(reference.parts, env);
}

export function resolveConfigValueOrThrow(
	config: string,
	description: string,
	env?: Record<string, string>,
	cache: "process" | "none" = "none",
): string {
	const reference = parseConfigValueReference(config);
	if (reference.type === "command") {
		const cached = cache === "process" ? commandResultCache.get(reference.config) : undefined;
		if (cached !== undefined) return cached;
		const result = executeCommandUncached(reference.config);
		if (result.kind !== "value") throw new ConfigValueCommandError(description, result, result.attempts);
		if (cache === "process") commandResultCache.set(reference.config, result.value);
		return result.value;
	}
	const resolvedValue = resolveTemplate(reference.parts, env);
	if (resolvedValue !== undefined) return resolvedValue;

	if (reference.type === "template") {
		const missingEnvVars = getMissingConfigValueEnvVarNames(config, env);
		if (missingEnvVars.length === 1) {
			throw new Error(`Failed to resolve ${description} from environment variable: ${missingEnvVars[0]}`);
		}
		if (missingEnvVars.length > 1) {
			throw new Error(`Failed to resolve ${description} from environment variables: ${missingEnvVars.join(", ")}`);
		}
	}

	throw new Error(`Failed to resolve ${description}`);
}

/**
 * Resolve all header values using the same resolution logic as API keys.
 */
export function resolveHeaders(
	headers: Record<string, string> | undefined,
	env?: Record<string, string>,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		const resolvedValue = resolveConfigValue(value, env);
		if (resolvedValue) {
			resolved[key] = resolvedValue;
		}
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}

export function resolveHeadersOrThrow(
	headers: Record<string, string> | undefined,
	description: string,
	env?: Record<string, string>,
): Record<string, string> | undefined {
	if (!headers) return undefined;
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers)) {
		resolved[key] = resolveConfigValueOrThrow(value, `${description} header "${key}"`, env);
	}
	return Object.keys(resolved).length > 0 ? resolved : undefined;
}

/** Forget the cached result of one config value, so its next resolution runs the command again. */
export function clearConfigValueCacheEntry(config: string): void {
	commandResultCache.delete(config);
}

/** Clear the config value command cache. Exported for testing. */
export function clearConfigValueCache(): void {
	commandResultCache.clear();
}
