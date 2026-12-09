import { anthropicMessagesApi } from "../api/anthropic-messages.lazy.ts";
import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { openrouterChatImagesApi } from "../api/openrouter-chat-images.lazy.ts";
import { openrouterImagesApi } from "../api/openrouter-images.lazy.ts";
import { typesafeSystemOneApi } from "../api/typesafe-system-one.lazy.ts";
import type { ApiKeyAuth, ApiKeyCredential, AuthContext, ModelAuth } from "../auth/types.ts";
import { createProvider, type Provider, type RefreshModelsContext } from "../models.ts";
import type { AnyModel, ProviderClassifier, ProviderEnv, ProviderImages, ProviderStreams } from "../types.ts";
import { isModelType } from "../utils/model-operations.ts";
import { OPENROUTER_CLASSIFIER_MODELS, OPENROUTER_IMAGE_MODELS, OPENROUTER_MODELS } from "./openrouter.models.ts";
import { type OpenRouterModel, openRouterCost } from "./openrouter-api.ts";
import {
	buildOpenRouterGatewayHeaders,
	CLOUDFLARE_ACCOUNT_ID_ENV,
	CLOUDFLARE_AIG_TOKEN_ENV,
	CLOUDFLARE_GATEWAY_ID_ENV,
	DEFAULT_OPENROUTER_V1_URL,
	OPENROUTER_API_KEY_ENV,
	OPENROUTER_BASE_URL_ENV,
	resolveOpenRouterApiBaseUrl,
	resolveOpenRouterRootUrl,
	resolveOpenRouterV1Url,
} from "./openrouter-gateway.ts";

const OPENROUTER_USER_MODELS_TIMEOUT_MS = 15_000;

async function resolveEnvOrCredential(
	name: string,
	ctx: AuthContext,
	credential: ApiKeyCredential | undefined,
	signal: AbortSignal,
): Promise<string | undefined> {
	const fromCredential = credential
		? name === OPENROUTER_API_KEY_ENV
			? credential.key
			: credential.env?.[name]
		: undefined;
	if (fromCredential !== undefined && fromCredential.trim() !== "") return fromCredential.trim();
	signal.throwIfAborted();
	const fromEnv = await ctx.env(name);
	signal.throwIfAborted();
	return fromEnv?.trim() || undefined;
}

function openRouterGatewayAuth(): ApiKeyAuth {
	return {
		name: "OpenRouter / Cloudflare AI Gateway",
		login: async (interaction) => {
			const key = (
				await interaction.prompt({
					type: "secret",
					message: "Enter OpenRouter API key (leave blank for Cloudflare BYOK)",
				})
			).trim();
			const accountId = (
				await interaction.prompt({
					type: "text",
					message: "Enter Cloudflare account ID",
				})
			).trim();
			const gatewayId = (
				await interaction.prompt({
					type: "text",
					message: "Enter Cloudflare AI Gateway ID",
				})
			).trim();
			const cfToken = (
				await interaction.prompt({
					type: "secret",
					message: "Enter Cloudflare AI Gateway token (optional, for Authenticated Gateway / BYOK)",
				})
			).trim();
			const env: ProviderEnv = {};
			if (accountId) env[CLOUDFLARE_ACCOUNT_ID_ENV] = accountId;
			if (gatewayId) env[CLOUDFLARE_GATEWAY_ID_ENV] = gatewayId;
			if (cfToken) env[CLOUDFLARE_AIG_TOKEN_ENV] = cfToken;
			return {
				type: "api_key",
				key,
				...(Object.keys(env).length > 0 ? { env } : {}),
			};
		},
		resolve: async ({ ctx, credential, signal }) => {
			const apiKey = await resolveEnvOrCredential(OPENROUTER_API_KEY_ENV, ctx, credential, signal);
			const cfAigToken = await resolveEnvOrCredential(CLOUDFLARE_AIG_TOKEN_ENV, ctx, credential, signal);
			const baseUrl = await resolveEnvOrCredential(OPENROUTER_BASE_URL_ENV, ctx, credential, signal);
			const accountId = await resolveEnvOrCredential(CLOUDFLARE_ACCOUNT_ID_ENV, ctx, credential, signal);
			const gatewayId = await resolveEnvOrCredential(CLOUDFLARE_GATEWAY_ID_ENV, ctx, credential, signal);

			if (!apiKey && !cfAigToken) return undefined;

			const env: ProviderEnv = {};
			if (baseUrl) env[OPENROUTER_BASE_URL_ENV] = baseUrl;
			if (accountId) env[CLOUDFLARE_ACCOUNT_ID_ENV] = accountId;
			if (gatewayId) env[CLOUDFLARE_GATEWAY_ID_ENV] = gatewayId;
			if (cfAigToken) env[CLOUDFLARE_AIG_TOKEN_ENV] = cfAigToken;

			const auth: ModelAuth = apiKey
				? cfAigToken
					? { apiKey, headers: { "cf-aig-authorization": `Bearer ${cfAigToken}` } }
					: { apiKey }
				: {
						headers: {
							"cf-aig-authorization": `Bearer ${cfAigToken!}`,
							Authorization: null,
							"x-api-key": null,
						},
					};

			return {
				auth,
				...(Object.keys(env).length > 0 ? { env } : {}),
				source: credential ? "stored credential" : apiKey ? OPENROUTER_API_KEY_ENV : CLOUDFLARE_AIG_TOKEN_ENV,
			};
		},
	};
}

function resolveModelForGateway<TModel extends { api: string; baseUrl: string }>(
	model: TModel,
	env: ProviderEnv | undefined,
): TModel {
	const rootUrl = resolveOpenRouterRootUrl(env, model.baseUrl);
	const resolvedBaseUrl = resolveOpenRouterApiBaseUrl(model.api, rootUrl);
	return resolvedBaseUrl === model.baseUrl ? model : { ...model, baseUrl: resolvedBaseUrl };
}

function openRouterGatewayStreams(streams: ProviderStreams): ProviderStreams {
	return {
		stream: (model, context, options) =>
			streams.stream(resolveModelForGateway(model, options?.env), context, options),
		streamSimple: (model, context, options) =>
			streams.streamSimple(resolveModelForGateway(model, options?.env), context, options),
	};
}

function openRouterGatewayImages(images: ProviderImages): ProviderImages {
	return {
		generateImages: (model, context, options) =>
			images.generateImages(resolveModelForGateway(model, options?.env), context, options),
	};
}

function openRouterGatewayClassifier(classifier: ProviderClassifier): ProviderClassifier {
	return {
		classify: (model, context, options) =>
			classifier.classify(resolveModelForGateway(model, options?.env), context, options),
	};
}

/**
 * Restrict an OpenRouter catalog to the chat models the key may use, with the key's limits and
 * prices from `GET /models/user`. Image and classifier models are returned unchanged. A missing
 * limit keeps the catalog value. Requests route through the configured OpenRouter / Cloudflare
 * AI Gateway base URL. When the endpoint rejects the key (401/403) or does not exist (404),
 * the catalog is returned unchanged.
 */
export async function personalizeOpenRouterCatalog(
	catalog: readonly AnyModel[],
	context: RefreshModelsContext,
): Promise<readonly AnyModel[]> {
	const credentialEnv = context.credential?.type === "api_key" ? context.credential.env : undefined;
	const apiKey =
		context.credential?.type === "oauth" ? context.credential.access : context.credential?.key?.trim() || undefined;
	const headers = buildOpenRouterGatewayHeaders({ apiKey, env: credentialEnv });
	if (!headers.authorization && !headers["cf-aig-authorization"]) return catalog;

	const v1Url = resolveOpenRouterV1Url(credentialEnv, context.baseUrl);
	const response = await fetch(`${v1Url}/models/user`, {
		headers: { accept: "application/json", ...headers },
		signal: AbortSignal.any([context.signal, AbortSignal.timeout(OPENROUTER_USER_MODELS_TIMEOUT_MS)]),
	});
	if (response.status === 401 || response.status === 403 || response.status === 404) return catalog;
	if (!response.ok) throw new Error(`OpenRouter model list request failed: ${response.status}`);
	const body: unknown = await response.json();
	if (typeof body !== "object" || body === null || !("data" in body) || !Array.isArray(body.data)) {
		throw new Error("Invalid OpenRouter model list response");
	}
	const allowed = new Map<string, OpenRouterModel>();
	for (const entry of body.data as unknown[]) {
		if (typeof entry === "object" && entry !== null && "id" in entry && typeof entry.id === "string") {
			allowed.set(entry.id, entry as OpenRouterModel);
		}
	}
	return catalog.flatMap((model): AnyModel[] => {
		if (!isModelType(model, "chat")) return [model];
		const entry = allowed.get(model.id);
		if (!entry) return [];
		return [
			{
				...model,
				// `||`: OpenRouter reports a missing limit as absent, null or 0, like the generator's fallback.
				contextWindow: entry.top_provider?.context_length || entry.context_length || model.contextWindow,
				maxTokens: entry.top_provider?.max_completion_tokens || model.maxTokens,
				cost: entry.pricing ? openRouterCost(entry.pricing) : model.cost,
			},
		];
	});
}

export function openrouterProvider(): Provider<"anthropic-messages" | "openai-completions"> {
	return createProvider<"anthropic-messages" | "openai-completions">({
		id: "openrouter",
		name: "Openrouter(Cloudflare proxy)",
		baseUrl: DEFAULT_OPENROUTER_V1_URL,
		auth: {
			apiKey: openRouterGatewayAuth(),
		},
		models: [
			...Object.values(OPENROUTER_MODELS),
			...Object.values(OPENROUTER_IMAGE_MODELS),
			...Object.values(OPENROUTER_CLASSIFIER_MODELS),
		],
		api: {
			"anthropic-messages": openRouterGatewayStreams(anthropicMessagesApi()),
			"openai-completions": openRouterGatewayStreams(openAICompletionsApi()),
		},
		images: {
			"openrouter-chat-images": openRouterGatewayImages(openrouterChatImagesApi()),
			"openrouter-images": openRouterGatewayImages(openrouterImagesApi()),
		},
		// OpenRouter serves TypeSafe's System One protocol at /v1/systemone.
		classifiers: { "typesafe-system-one": openRouterGatewayClassifier(typesafeSystemOneApi()) },
	});
}
