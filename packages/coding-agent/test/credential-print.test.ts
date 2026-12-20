import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import { describe, expect, test, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { AuthCommandError, isAuthCommandHelp, parseAuthCommand } from "../src/cli/auth-command.ts";
import { resolveCredentialForPrint } from "../src/cli/credential-print.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { main } from "../src/main.ts";

async function createRuntime(credentials: AuthStorage): Promise<ModelRuntime> {
	return ModelRuntime.create({
		credentials,
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
	});
}

describe("credential print commands", () => {
	test("prints a resolved API key", async () => {
		const runtime = await createRuntime(
			AuthStorage.inMemory({ openrouter: { type: "api_key", key: "test-api-key" } }),
		);
		const args = parseArgs(["--provider", "openrouter"]);

		await expect(resolveCredentialForPrint(args, runtime, "api_key")).resolves.toBe("test-api-key");
	});

	test("resolves --model without --provider only among catalog models of configured providers", async () => {
		const runtime = await createRuntime(
			AuthStorage.inMemory({
				"github-copilot": { type: "api_key", key: "copilot-test-key" },
				openrouter: { type: "api_key", key: "openrouter-test-key" },
			}),
		);

		// Copilot has no typesafe/jev-router; an uncatalogued id on a configured provider must not count as a match.
		await expect(
			resolveCredentialForPrint(parseArgs(["--model", "typesafe/jev-router"]), runtime, "api_key"),
		).resolves.toBe("openrouter-test-key");
	});

	test("resolves --model without --provider for a key from an environment variable", async () => {
		// #12667: only auth.json credentials were considered, so env and models.json keys gave "Model not found".
		vi.stubEnv("OPENROUTER_API_KEY", "env-test-key");
		try {
			const runtime = await createRuntime(AuthStorage.inMemory({}));
			await expect(
				resolveCredentialForPrint(parseArgs(["--model", "openrouter/typesafe/jev-router"]), runtime, "api_key"),
			).resolves.toBe("env-test-key");
		} finally {
			vi.unstubAllEnvs();
		}
	});

	test("prints bearer tokens resolved from an Authorization header", async () => {
		const runtime = await createRuntime(
			AuthStorage.inMemory({
				"header-auth": {
					type: "oauth",
					access: "header-test-token",
					refresh: "test-refresh-token",
					expires: Date.now() + 60 * 60 * 1000,
				},
			}),
		);
		const unused = () => {
			throw new Error("unused");
		};
		runtime.registerNativeProvider({
			id: "header-auth",
			name: "Header Auth",
			auth: {
				oauth: {
					name: "Header Auth account",
					login: unused,
					refresh: async (credential) => credential,
					toAuth: async (credential) => ({ headers: { Authorization: `Bearer ${credential.access}` } }),
				},
			},
			getModels: () => [],
			stream: unused,
			streamSimple: unused,
		});
		const args = parseArgs(["--provider", "header-auth"]);

		await expect(resolveCredentialForPrint(args, runtime, "bearer_token")).resolves.toBe("header-test-token");
	});

	test("refreshes an expired OAuth token before printing it", async () => {
		const storage = AuthStorage.inMemory({
			"github-copilot": {
				type: "oauth",
				access: "old-test-token",
				refresh: "test-refresh-token",
				expires: 0,
			},
		});
		const runtime = await createRuntime(storage);
		const refresh = vi.fn(async () => ({
			type: "oauth" as const,
			access: "fresh-test-token",
			refresh: "test-refresh-token",
			expires: Date.now() + 60 * 60 * 1000,
		}));
		const oauth = runtime.getProvider("github-copilot")?.auth.oauth;
		if (!oauth) throw new Error("GitHub Copilot OAuth provider is not registered");
		oauth.refresh = refresh;
		const args = parseArgs(["--provider", "github-copilot"]);

		await expect(resolveCredentialForPrint(args, runtime, "bearer_token")).resolves.toBe("fresh-test-token");
		expect(refresh).toHaveBeenCalledOnce();
		expect(await storage.read("github-copilot")).toMatchObject({ access: "fresh-test-token" });
	});

	test("reports unknown auth options like package commands", async () => {
		const originalExitCode = process.exitCode;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			process.exitCode = undefined;
			await main(["auth", "check", "--provider", "github-copilot", "--credentails"]);
			const stderr = errorSpy.mock.calls.map(([message]) => String(message)).join("\n");
			expect(stderr).toContain('Unknown option --credentails for "auth check".');
			expect(stderr).toContain(
				'Use "pi --help" or "pi auth check --provider <provider> [--json] [--credentials] [--no-refresh]".',
			);
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = originalExitCode;
			errorSpy.mockRestore();
		}
	});

	test("parses credential commands and rejects invalid arguments or credential types", async () => {
		const runtime = await createRuntime(
			AuthStorage.inMemory({
				"github-copilot": {
					type: "oauth",
					access: "test-token-not-to-be-printed",
					refresh: "test-refresh-token",
					expires: Date.now() + 60 * 60 * 1000,
				},
			}),
		);

		expect(parseAuthCommand(["auth", "print-api-key", "--provider", "openrouter"])).toEqual({
			kind: "api_key",
			args: ["--provider", "openrouter"],
			json: false,
			credentials: false,
			noRefresh: false,
		});
		expect(parseAuthCommand(["auth", "print-bearer-token"])).toMatchObject({ kind: "bearer_token" });
		expect(parseAuthCommand(["auth", "print-bearer-token", "--min-expiry", "30m"])).toEqual({
			kind: "bearer_token",
			args: [],
			json: false,
			credentials: false,
			noRefresh: false,
			minExpiryMs: 30 * 60_000,
		});
		expect(() => parseAuthCommand(["auth", "print-api-key", "--min-expiry", "30m"])).toThrow(
			"only supported by print-bearer-token",
		);
		expect(isAuthCommandHelp(["auth", "--help"])).toBe(true);
		expect(isAuthCommandHelp(["auth", "print-api-key", "--help"])).toBe(true);
		expect(isAuthCommandHelp(["auth", "print-bearer-token", "-h"])).toBe(true);
		expect(isAuthCommandHelp(["auth", "check", "--help"])).toBe(true);
		expect(() => parseAuthCommand(["auth", "unknown"])).toThrow(AuthCommandError);
		await expect(resolveCredentialForPrint(parseArgs([]), runtime, "api_key")).rejects.toThrow(
			"requires --provider <provider> or --model <model>",
		);
		await expect(
			resolveCredentialForPrint(parseArgs(["--provider", "github-copilot"]), runtime, "api_key"),
		).rejects.toThrow("configured with OAuth");
	});
});
