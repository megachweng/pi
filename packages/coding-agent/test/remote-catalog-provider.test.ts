import {
	createModels,
	type ImageModel,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	isModelType,
} from "@earendil-works/pi-ai";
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

	it("parses models.dev v2 capabilities.reasoning, effort, tools, and cost for GitHub Copilot", async () => {
		globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.startsWith("https://models.dev/")) {
				return new Response(
					JSON.stringify({
						"github-copilot": {
							models: {
								"gpt-6-v2": {
									id: "gpt-6-v2",
									type: "chat",
									name: "GPT-6 v2",
									modalities: { input: ["text", "image"], output: ["text"] },
									capabilities: {
										tools: { supported: true },
										reasoning: {
											supported: true,
											effort: ["none", "low", "medium", "high", "xhigh"],
										},
									},
									limit: { context: 400000, output: 64000 },
									cost: {
										text: {
											input: { price: 2.5, cache: { read: 0.25, write: { "5m": 3.125 } } },
											output: { price: 10 },
										},
									},
								},
								"no-tools-model": {
									id: "no-tools-model",
									type: "chat",
									name: "No Tools",
									modalities: { input: ["text"], output: ["text"] },
									capabilities: {
										tools: { supported: false },
										reasoning: { supported: true },
									},
								},
							},
						},
					}),
					{ status: 200, headers: { "content-type": "application/json", etag: '"v2"' } },
				);
			}
			if (url.endsWith("/models")) {
				return new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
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
		const models = createModels({
			credentials,
			modelsStore: new InMemoryModelsStore(),
		});
		models.setProvider(withGitHubCopilotLiveCatalog(githubCopilotProvider()));
		await models.refresh({ allowNetwork: true, force: true });

		const gpt6 = models.getModel("github-copilot", "gpt-6-v2");
		expect(gpt6).toBeDefined();
		expect(gpt6?.reasoning).toBe(true);
		expect(gpt6?.input).toEqual(["text", "image"]);
		expect(gpt6?.cost).toEqual({ input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 3.125 });
		expect(gpt6?.thinkingLevelMap).toEqual({
			off: "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: null,
		});
		expect(models.getModel("github-copilot", "no-tools-model")).toBeUndefined();
	});

	it("preserves built-in Copilot reasoning metadata and self-heals a corrupted model_store cache", async () => {
		const baselineProvider = githubCopilotProvider();
		const baselineReasoningModel = baselineProvider.getModels().find((m) => m.reasoning);
		expect(baselineReasoningModel).toBeDefined();

		const store = new InMemoryModelsStore();
		await store.write("github-copilot", {
			models: [
				{
					...baselineReasoningModel!,
					reasoning: false,
					thinkingLevelMap: undefined,
				},
			],
			checkedAt: Date.now(),
			lastModified: Date.now(),
			etag: '"stale-broken-etag"',
		});

		const seenIfNoneMatch: (string | null)[] = [];
		globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.startsWith("https://models.dev/")) {
				const headers = new Headers(init?.headers);
				seenIfNoneMatch.push(headers.get("if-none-match"));
				return new Response(
					JSON.stringify({
						"github-copilot": {
							models: {
								[baselineReasoningModel!.id]: {
									id: baselineReasoningModel!.id,
									type: "chat",
									name: baselineReasoningModel!.name,
									modalities: { input: ["text"], output: ["text"] },
									capabilities: {
										tools: { supported: true },
										reasoning: { supported: true, effort: ["low", "medium", "high"] },
									},
								},
							},
						},
					}),
					{ status: 200, headers: { "content-type": "application/json", etag: '"healed-etag"' } },
				);
			}
			if (url.endsWith("/models")) {
				return new Response(JSON.stringify({ data: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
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
		const models = createModels({ credentials, modelsStore: store });
		models.setProvider(withGitHubCopilotLiveCatalog(githubCopilotProvider()));

		// Even before network refresh, built-in reasoning metadata is preserved.
		await models.refresh({ allowNetwork: false });
		const offlineModel = models.getModel("github-copilot", baselineReasoningModel!.id);
		expect(offlineModel?.reasoning).toBe(true);
		expect(offlineModel?.thinkingLevelMap).toEqual(baselineReasoningModel!.thinkingLevelMap);

		// When online with force: false, the corrupted cache bypasses the 4h throttle and omits If-None-Match.
		await models.refresh({ allowNetwork: true, force: false });
		expect(seenIfNoneMatch).toEqual([null]);
		const healedStore = await store.read("github-copilot");
		const healedCached = healedStore?.models.find((m) => m.id === baselineReasoningModel!.id);
		expect(healedCached && isModelType(healedCached, "chat") && healedCached.reasoning).toBe(true);
	});

	it("restores OpenRouter image models saved by pi-lite 1.7.0 with the chat completions image API", async () => {
		// pi 1.7.0 saved chat completions image models as openrouter-images, which now means POST /images.
		const store = new InMemoryModelsStore();
		const oldImageModel: ImageModel<"openrouter-images"> = {
			type: "image",
			id: "old-image",
			name: "Old Image",
			api: "openrouter-images",
			provider: "openrouter",
			baseUrl: "https://gateway.ai.cloudflare.com/v1/acc1/gw1/openrouter/v1",
			input: ["text"],
			output: ["image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		await store.write("openrouter", { models: [oldImageModel], checkedAt: 1 });
		const models = createModels({ credentials: new InMemoryCredentialStore(), modelsStore: store });
		models.setProvider(withOpenRouterLiveCatalog(openrouterProvider(), personalizeOpenRouterCatalog));

		await models.refresh({ allowNetwork: false });

		const restored = models.getAllModels("openrouter").find((model) => model.id === "old-image");
		expect(restored?.api).toBe("openrouter-chat-images");
	});

	it("routes gateway image models served only by POST /images to openrouter-images", async () => {
		const gatewayRoot = "https://gateway.ai.cloudflare.com/v1/acc1/gw1/openrouter";
		const imageItem = (id: string, endpoints: string[]) => ({
			id,
			name: id,
			endpoints,
			architecture: { input_modalities: ["text"], output_modalities: ["image"] },
			pricing: { prompt: "0", completion: "0" },
		});
		globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const list = (data: unknown[]) =>
				new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });
			if (url === `${gatewayRoot}/v1/models?output_modalities=image`) {
				return list([
					imageItem("vendor/images-only", ["/api/v1/images"]),
					imageItem("vendor/chat-image", ["/api/v1/chat/completions"]),
					imageItem("vendor/both", ["/api/v1/images", "/api/v1/chat/completions"]),
				]);
			}
			if (url.startsWith(`${gatewayRoot}/v1/models`) && !url.endsWith("/models/user")) return list([]);
			if (url === `${gatewayRoot}/v1/models/user`) return new Response("Not Found", { status: 404 });
			throw new Error(`Unexpected URL: ${url}`);
		}) as unknown as typeof globalThis.fetch;

		const credentials = new InMemoryCredentialStore();
		await credentials.modify("openrouter", async () => ({
			type: "api_key",
			key: "or-key",
			env: { OPENROUTER_BASE_URL: gatewayRoot },
		}));
		const models = createModels({ credentials, modelsStore: new InMemoryModelsStore() });
		models.setProvider(withOpenRouterLiveCatalog(openrouterProvider(), personalizeOpenRouterCatalog));

		await models.refresh({ allowNetwork: true, force: true });

		const apiOf = (id: string) => models.getAllModels("openrouter").find((model) => model.id === id);
		expect(apiOf("vendor/images-only")?.api).toBe("openrouter-images");
		expect(apiOf("vendor/images-only")?.baseUrl).toBe(`${gatewayRoot}/v1`);
		expect(apiOf("vendor/chat-image")?.api).toBe("openrouter-chat-images");
		expect(apiOf("vendor/both")?.api).toBe("openrouter-chat-images");
	});
});
