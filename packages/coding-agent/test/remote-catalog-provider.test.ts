import { createModels, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { openrouterProvider, personalizeOpenRouterCatalog } from "@earendil-works/pi-ai/providers/openrouter";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withGitHubCopilotLiveCatalog, withOpenRouterLiveCatalog } from "../src/core/remote-catalog-provider.ts";

describe("whitelisted live catalog refresh (models.dev, Copilot /models, Cloudflare AI Gateway)", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	it("refreshes GitHub Copilot from models.dev and synthesizes unlisted models from Copilot /models without calling pi.dev", async () => {
		const requestedUrls: string[] = [];
		globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			requestedUrls.push(url);

			if (url.startsWith("https://models.dev/")) {
				return new Response(
					JSON.stringify({
						"github-copilot": {
							models: {
								"gpt-6-from-models-dev": {
									id: "gpt-6-from-models-dev",
									name: "GPT-6 From Models.dev",
									tool_call: true,
									reasoning: true,
									limit: { context: 256000, output: 32000 },
									cost: { input: 1, output: 2 },
								},
							},
						},
					}),
					{ status: 200, headers: { "content-type": "application/json", etag: '"v1"' } },
				);
			}

			if (url === "https://api.enterprise.githubcopilot.com/models") {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "gpt-6-from-models-dev",
								name: "GPT-6 From Models.dev",
								model_picker_enabled: true,
								capabilities: { type: "chat", supports: { tool_calls: true } },
							},
							{
								id: "claude-sonnet-9-internal",
								name: "Claude Sonnet 9 Internal",
								model_picker_enabled: true,
								supported_endpoints: ["/v1/messages"],
								capabilities: {
									type: "chat",
									limits: { max_context_window_tokens: 300000, max_output_tokens: 32768 },
									supports: { tool_calls: true, vision: true, adaptive_thinking: true },
								},
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}

			throw new Error(`Unexpected URL: ${url}`);
		}) as unknown as typeof globalThis.fetch;

		const credentials = new InMemoryCredentialStore();
		await credentials.modify("github-copilot", async () => ({
			type: "oauth",
			refresh: "gho_r",
			access: "tid=1;proxy-ep=proxy.enterprise.githubcopilot.com",
			expires: Date.now() + 3_600_000,
		}));
		const models = createModels({ credentials, modelsStore: new InMemoryModelsStore() });
		models.setProvider(withGitHubCopilotLiveCatalog(githubCopilotProvider()));

		await models.refresh({ allowNetwork: true, force: true });

		expect(requestedUrls.some((url) => url.includes("pi.dev"))).toBe(false);
		expect(requestedUrls.some((url) => url.startsWith("https://models.dev/"))).toBe(true);
		expect(requestedUrls).toContain("https://api.enterprise.githubcopilot.com/models");

		const ids = models.getModels("github-copilot").map((m) => m.id);
		expect(ids).toContain("gpt-6-from-models-dev");
		expect(ids).toContain("claude-sonnet-9-internal");
		const internalClaude = models.getModel("github-copilot", "claude-sonnet-9-internal");
		expect(internalClaude?.api).toBe("anthropic-messages");
		expect(internalClaude?.contextWindow).toBe(300000);
	});

	it("refreshes OpenRouter models through the configured Cloudflare AI Gateway without calling pi.dev or openrouter.ai", async () => {
		const requestedUrls: string[] = [];
		const gatewayRoot = "https://gateway.ai.cloudflare.com/v1/acc1/gw1/openrouter";
		globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			requestedUrls.push(url);

			if (url === `${gatewayRoot}/v1/models`) {
				return new Response(
					JSON.stringify({
						data: [
							{
								id: "anthropic/claude-sonnet-5",
								name: "Claude Sonnet 5",
								supported_parameters: ["tools", "reasoning"],
								context_length: 200000,
								top_provider: { max_completion_tokens: 16384 },
								pricing: { prompt: "0.000003", completion: "0.000015" },
							},
							{
								id: "openai/gpt-5",
								name: "GPT-5",
								supported_parameters: ["tools"],
								context_length: 128000,
								top_provider: { max_completion_tokens: 16384 },
								pricing: { prompt: "0.000002", completion: "0.000008" },
							},
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.startsWith(`${gatewayRoot}/v1/models?output_modalities=`)) {
				return new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (url === `${gatewayRoot}/v1/models/user`) {
				return new Response("Not Found", { status: 404 });
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as unknown as typeof globalThis.fetch;

		const credentials = new InMemoryCredentialStore();
		await credentials.modify("openrouter", async () => ({
			type: "api_key",
			key: "or-key",
			env: {
				OPENROUTER_BASE_URL: `${gatewayRoot}/v1`,
				CLOUDFLARE_AIG_TOKEN: "cf-tok",
			},
		}));
		const models = createModels({ credentials, modelsStore: new InMemoryModelsStore() });
		models.setProvider(withOpenRouterLiveCatalog(openrouterProvider(), personalizeOpenRouterCatalog));

		await models.refresh({ allowNetwork: true, force: true });

		expect(requestedUrls.some((url) => url.includes("pi.dev") || url.includes("openrouter.ai"))).toBe(false);
		expect(requestedUrls).toContain(`${gatewayRoot}/v1/models`);

		const claude = models.getModel("openrouter", "anthropic/claude-sonnet-5");
		const gpt = models.getModel("openrouter", "openai/gpt-5");
		expect(claude?.api).toBe("anthropic-messages");
		expect(claude?.baseUrl).toBe(gatewayRoot);
		expect(gpt?.api).toBe("openai-completions");
		expect(gpt?.baseUrl).toBe(`${gatewayRoot}/v1`);
	});
});
