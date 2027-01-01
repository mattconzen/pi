/** Credential-command failures stay actionable without retaining command text or output. */
import { performance } from "node:perf_hooks";
import { execSync, spawnSync } from "child_process";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import {
	clearConfigValueCache,
	resolveConfigValue,
	resolveConfigValueOrThrow,
} from "../src/core/resolve-config-value.ts";
import { getShellConfig } from "../src/utils/shell.ts";

vi.mock("child_process", () => ({ execSync: vi.fn(), spawnSync: vi.fn() }));
vi.mock("../src/utils/shell.ts", () => ({
	getShellConfig: vi.fn(() => ({ shell: "configured-shell", args: ["-c"] })),
	SHELL_COMMAND_ENV_VAR: "PI_SHELL_COMMAND",
}));

const command = "!credential-helper --secret=command-secret";
const description = 'API key for provider "test-provider"';

function timeout(): Error {
	return Object.assign(new Error("command-secret stdout-secret stderr-secret"), {
		code: "ETIMEDOUT",
		status: null,
		signal: "SIGKILL",
		stdout: "stdout-secret",
		stderr: "stderr-secret",
	});
}

beforeEach(() => {
	clearConfigValueCache();
	vi.mocked(execSync).mockReset();
	vi.mocked(spawnSync).mockReset();
});
afterEach(() => clearConfigValueCache());

describe("credential-command resolution", () => {
	test("retries one timeout before returning a successful refresh", () => {
		vi.mocked(execSync)
			.mockImplementationOnce(() => {
				throw timeout();
			})
			.mockReturnValueOnce(" refreshed-key ");
		expect(resolveConfigValueOrThrow(command, description)).toBe("refreshed-key");
		expect(execSync).toHaveBeenCalledTimes(2);
		for (const [, options] of vi.mocked(execSync).mock.calls) {
			expect(options).toMatchObject({ timeout: expect.any(Number), killSignal: "SIGKILL" });
			expect(Number(options?.timeout)).toBeGreaterThan(0);
			expect(Number(options?.timeout)).toBeLessThanOrEqual(10_000);
		}
	});

	test("shares a total deadline across timeout attempts", () => {
		vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(15_000);
		vi.mocked(execSync).mockImplementation(() => {
			throw timeout();
		});
		expect(() => resolveConfigValueOrThrow(command, description)).toThrow("[CONFIG_VALUE_COMMAND_TIMEOUT]");
		expect(vi.mocked(execSync).mock.calls.map(([, options]) => options?.timeout)).toEqual([10_000, 5_000]);
	});

	test("does not retry after the total deadline has elapsed", () => {
		vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValueOnce(20_000);
		vi.mocked(execSync).mockImplementation(() => {
			throw timeout();
		});
		expect(() => resolveConfigValueOrThrow(command, description)).toThrow("[CONFIG_VALUE_COMMAND_TIMEOUT]");
		expect(execSync).toHaveBeenCalledTimes(1);
	});

	test("preserves timeout classification through stored credential reads", async () => {
		vi.mocked(execSync).mockImplementation(() => {
			throw timeout();
		});
		const storage = AuthStorage.inMemory({ provider: { type: "api_key", key: command } });
		await expect(storage.read("provider")).rejects.toMatchObject({
			code: "CONFIG_VALUE_COMMAND_TIMEOUT",
			attempts: 2,
		});
		expect(execSync).toHaveBeenCalledTimes(2);
	});

	test("stops after two timed-out attempts with a sanitized reason", () => {
		vi.mocked(execSync).mockImplementation(() => {
			throw timeout();
		});
		let caught: unknown;
		try {
			resolveConfigValueOrThrow(command, description);
		} catch (error) {
			caught = error;
		}
		expect(caught).toMatchObject({ code: "CONFIG_VALUE_COMMAND_TIMEOUT", attempts: 2 });
		expect(String(caught)).toContain("[CONFIG_VALUE_COMMAND_TIMEOUT]");
		expect(String(caught)).toContain("timed out");
		expect(caught).not.toHaveProperty("cause");
		for (const secret of ["command-secret", "stdout-secret", "stderr-secret", "credential-helper"]) {
			expect(String(caught)).not.toContain(secret);
			expect(JSON.stringify(caught)).not.toContain(secret);
		}
		expect(execSync).toHaveBeenCalledTimes(2);
	});

	test.each([
		{ status: 1, signal: null, reason: "exit 1" },
		{ status: null, signal: "SIGTERM", reason: "signal" },
	])("does not retry a helper failure: $reason", ({ status, signal, reason }) => {
		vi.mocked(execSync).mockImplementation(() => {
			throw Object.assign(new Error("command-secret"), { status, signal });
		});
		expect(() => resolveConfigValueOrThrow(command, description)).toThrow("[CONFIG_VALUE_COMMAND_FAILED]");
		expect(() => resolveConfigValueOrThrow(command, description)).toThrow(reason);
		expect(() => resolveConfigValueOrThrow(command, description)).toThrow("Sign in");
		expect(execSync).toHaveBeenCalledTimes(3);
	});

	test("does not retry empty output and tells the user how to recover", () => {
		vi.mocked(execSync).mockReturnValue("  \n");
		expect(() => resolveConfigValueOrThrow(command, description)).toThrow("[CONFIG_VALUE_COMMAND_EMPTY]");
		expect(execSync).toHaveBeenCalledTimes(1);
	});

	test("does not cache a failed command or replay a successful command", () => {
		vi.mocked(execSync)
			.mockImplementationOnce(() => {
				throw Object.assign(new Error("failure"), { status: 1 });
			})
			.mockReturnValue("key");
		expect(resolveConfigValue(command)).toBeUndefined();
		expect(resolveConfigValue(command)).toBe("key");
		expect(resolveConfigValue(command)).toBe("key");
		expect(execSync).toHaveBeenCalledTimes(2);
	});

	test("classifies configured-shell timeout without falling back to another shell", () => {
		vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
		vi.mocked(spawnSync).mockReturnValue({
			pid: 1,
			output: [],
			stdout: "stdout-secret",
			stderr: "stderr-secret",
			status: null,
			signal: "SIGKILL",
			error: Object.assign(timeout(), { code: "ETIMEDOUT" }),
		});
		expect(() => resolveConfigValueOrThrow(command, description)).toThrow("[CONFIG_VALUE_COMMAND_TIMEOUT]");
		expect(spawnSync).toHaveBeenCalledTimes(2);
		expect(execSync).not.toHaveBeenCalled();
		expect(getShellConfig).toHaveBeenCalled();
	});
});
