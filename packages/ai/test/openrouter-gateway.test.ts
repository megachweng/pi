import { describe, expect, it } from "vitest";
import { createModels } from "../src/models.ts";
import { openrouterProvider } from "../src/providers/openrouter.ts";
import {
	buildOpenRouterGatewayHeaders,
	normalizeOpenRouterRootUrl,
	resolveOpenRouterApiBaseUrl,
	resolveOpenRouterRootUrl,
	resolveOpenRouterV1Url,
} from "../src/providers/openrouter-gateway.ts";

describe("OpenRouter Cloudflare AI Gateway helpers", () => {
	it("normalizes trailing slashes and trailing /v1 into a single gateway root", () => {
		expect(normalizeOpenRouterRootUrl("https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter/v1")).toBe(
			"https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter",
		);
		expect(normalizeOpenRouterRootUrl("https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter/v1/")).toBe(
			"https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter",
		);
		expect(normalizeOpenRouterRootUrl("https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter/")).toBe(
			"https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter",
		);
		expect(normalizeOpenRouterRootUrl("https://openrouter.ai/api/v1")).toBe("https://openrouter.ai/api");
	});

	it("resolves gateway root from explicit override, OPENROUTER_BASE_URL, or Cloudflare account+gateway IDs", () => {
		expect(
			resolveOpenRouterRootUrl(
				{
					CLOUDFLARE_ACCOUNT_ID: "my-acc",
					CLOUDFLARE_GATEWAY_ID: "my-gw",
				},
				"https://openrouter.ai/api/v1",
			),
		).toBe("https://gateway.ai.cloudflare.com/v1/my-acc/my-gw/openrouter");

		expect(
			resolveOpenRouterRootUrl({
				OPENROUTER_BASE_URL: "https://gateway.ai.cloudflare.com/v1/acc2/gw2/openrouter/v1",
				CLOUDFLARE_ACCOUNT_ID: "ignored",
				CLOUDFLARE_GATEWAY_ID: "ignored",
			}),
		).toBe("https://gateway.ai.cloudflare.com/v1/acc2/gw2/openrouter");

		expect(
			resolveOpenRouterRootUrl(
				{ OPENROUTER_BASE_URL: "https://gateway.ai.cloudflare.com/v1/acc2/gw2/openrouter" },
				"https://gateway.ai.cloudflare.com/v1/explicit/gw/openrouter/v1",
			),
		).toBe("https://gateway.ai.cloudflare.com/v1/explicit/gw/openrouter");
	});

	it("maps anthropic-messages to gatewayRoot and openai-completions to gatewayRoot/v1", () => {
		const root = "https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter";
		expect(resolveOpenRouterApiBaseUrl("anthropic-messages", root)).toBe(
			"https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter",
		);
		expect(resolveOpenRouterApiBaseUrl("openai-completions", root)).toBe(
			"https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter/v1",
		);
		expect(resolveOpenRouterApiBaseUrl("openrouter-images", root)).toBe(
			"https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter/v1",
		);
		expect(resolveOpenRouterV1Url({ OPENROUTER_BASE_URL: `${root}/v1` })).toBe(`${root}/v1`);
	});

	it("builds auth headers for unauthenticated gateway, authenticated gateway, and BYOK", () => {
		expect(buildOpenRouterGatewayHeaders({ env: { OPENROUTER_API_KEY: "or-key" } })).toEqual({
			authorization: "Bearer or-key",
		});
		expect(
			buildOpenRouterGatewayHeaders({
				env: { OPENROUTER_API_KEY: "or-key", CLOUDFLARE_AIG_TOKEN: "cf-tok" },
			}),
		).toEqual({
			authorization: "Bearer or-key",
			"cf-aig-authorization": "Bearer cf-tok",
		});
		expect(buildOpenRouterGatewayHeaders({ env: { CLOUDFLARE_AIG_TOKEN: "cf-tok" } })).toEqual({
			"cf-aig-authorization": "Bearer cf-tok",
		});
	});

	it("has no OAuth login and supports all three auth modes in openrouterProvider", async () => {
		const provider = openrouterProvider();
		expect(provider.auth.oauth).toBeUndefined();

		const models = createModels();
		models.setProvider(provider);

		// BYOK mode: CLOUDFLARE_AIG_TOKEN only
		const byokAuth = await models.getAuth("openrouter", {
			env: { CLOUDFLARE_AIG_TOKEN: "cf-only-token", CLOUDFLARE_ACCOUNT_ID: "a1", CLOUDFLARE_GATEWAY_ID: "g1" },
		});
		expect(byokAuth?.auth.headers?.["cf-aig-authorization"]).toBe("Bearer cf-only-token");
		expect(byokAuth?.auth.headers?.Authorization).toBeNull();
		expect(byokAuth?.auth.headers?.["x-api-key"]).toBeNull();

		// Authenticated gateway mode: both keys
		const dualAuth = await models.getAuth("openrouter", {
			env: { OPENROUTER_API_KEY: "or-123", CLOUDFLARE_AIG_TOKEN: "cf-456" },
		});
		expect(dualAuth?.auth.apiKey).toBe("or-123");
		expect(dualAuth?.auth.headers?.["cf-aig-authorization"]).toBe("Bearer cf-456");

		// Interactive /login collects account ID + gateway ID separately and stores them in env
		const answers = ["or-key-login", "acc-123", "passthrough", "cf-tok-login"];
		let idx = 0;
		const credential = await provider.auth.apiKey?.login?.({
			signal: new AbortController().signal,
			prompt: async () => answers[idx++] ?? "",
			notify: () => {},
		});
		expect(credential).toEqual({
			type: "api_key",
			key: "or-key-login",
			env: {
				CLOUDFLARE_ACCOUNT_ID: "acc-123",
				CLOUDFLARE_GATEWAY_ID: "passthrough",
				CLOUDFLARE_AIG_TOKEN: "cf-tok-login",
			},
		});
	});
});
