import {
	type AnyModel,
	type ClassifierModel,
	getModelType,
	type ImageModel,
	isModelType,
	type Model,
	type ModelsStoreEntry,
	type ModelType,
	type Provider,
	type RefreshModelsContext,
	type ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import {
	COPILOT_DEFAULT_BASE_URL,
	COPILOT_STATIC_HEADERS,
	inferCopilotChatApi,
	parseDiscoveredCopilotModel,
	synthesizeCopilotModel,
} from "@earendil-works/pi-ai/providers/github-copilot-discovery";
import {
	type OpenRouterModel,
	openRouterCost,
	openRouterImageCost,
} from "@earendil-works/pi-ai/providers/openrouter-api";
import {
	buildOpenRouterGatewayHeaders,
	resolveOpenRouterApiBaseUrl,
	resolveOpenRouterRootUrl,
} from "@earendil-works/pi-ai/providers/openrouter-gateway";
import { fetchWithRetry } from "../utils/management-http.ts";

const MODELS_DEV_API_URL = "https://models.dev/experimental/v2.0/api.json";
const COPILOT_API_VERSION = "2026-06-01";
const CATALOG_FETCH_TIMEOUT_MS = 10_000;
export const REMOTE_CATALOG_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const REMOTE_CATALOG_MODEL_TYPES: readonly ModelType[] = ["chat", "image", "classifier"];

function mergeModels<TModel extends AnyModel>(baseline: readonly TModel[], dynamic: readonly TModel[]): TModel[] {
	const merged = new Map<string, TModel>();
	for (const model of [...baseline, ...dynamic]) merged.set(`${getModelType(model)}\0${model.id}`, model);
	return [...merged.values()];
}

function mergeCopilotModels<TModel extends AnyModel>(
	baseline: readonly TModel[],
	dynamic: readonly TModel[],
): TModel[] {
	const merged = new Map<string, TModel>();
	for (const model of baseline) {
		merged.set(`${getModelType(model)}\0${model.id}`, model);
	}
	for (const model of dynamic) {
		const key = `${getModelType(model)}\0${model.id}`;
		const existing = merged.get(key);
		if (!existing || !isModelType(existing, "chat") || !isModelType(model, "chat")) {
			merged.set(key, model);
			continue;
		}
		merged.set(key, {
			...existing,
			name: model.name || existing.name,
			contextWindow: Math.max(existing.contextWindow, model.contextWindow),
			maxTokens: Math.max(existing.maxTokens, model.maxTokens),
			reasoning: existing.reasoning || model.reasoning,
			input: model.input.includes("image") || !existing.input.includes("image") ? model.input : existing.input,
			...(!existing.thinkingLevelMap && model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
		} as TModel);
	}
	return [...merged.values()];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstWritePrice(write: unknown): number | undefined {
	if (typeof write === "number" && Number.isFinite(write)) return write;
	const rec = asRecord(write);
	if (!rec) return undefined;
	for (const value of Object.values(rec)) {
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return undefined;
}

const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

function buildEffortThinkingLevelMap(effortValues: readonly string[]): ThinkingLevelMap | undefined {
	if (effortValues.length === 0) return undefined;
	const supported = new Set(effortValues);
	if (!THINKING_LEVELS.some((level) => supported.has(level)) && !supported.has("none")) return undefined;
	const map: ThinkingLevelMap = { off: supported.has("none") ? "none" : null };
	for (const level of THINKING_LEVELS) {
		map[level] = supported.has(level) ? level : null;
	}
	return map;
}

const ALLOWED_MODELS_DEV_TYPES = new Set(["chat", "llm"]);

function parseModelsDevCopilotModels(
	payload: unknown,
): Model<"anthropic-messages" | "openai-completions" | "openai-responses">[] {
	const root = asRecord(payload);
	const copilot = asRecord(root?.["github-copilot"]);
	const modelsMap = asRecord(copilot?.models);
	if (!modelsMap) return [];

	const results: Model<"anthropic-messages" | "openai-completions" | "openai-responses">[] = [];
	for (const [key, raw] of Object.entries(modelsMap)) {
		const item = asRecord(raw);
		if (!item) continue;
		const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : key;
		if (item.status === "deprecated") continue;
		const itemType = item.type;
		if (typeof itemType === "string" && !ALLOWED_MODELS_DEV_TYPES.has(itemType)) {
			continue;
		}

		const capabilities = asRecord(item.capabilities);
		const toolsCap = asRecord(capabilities?.tools);
		const toolCall = toolsCap?.supported ?? item.tool_call ?? capabilities?.tool_call;
		if (toolCall === false) continue;

		const api = inferCopilotChatApi(id);
		const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
		const modalities = asRecord(item.modalities);
		const inputModalities = Array.isArray(modalities?.input) ? modalities.input : [];
		const hasImage = inputModalities.some((m) => typeof m === "string" && (m === "image" || m.startsWith("image/")));
		const input: ("text" | "image")[] = hasImage ? ["text", "image"] : ["text"];

		const limit = asRecord(item.limit);
		const contextWindow = asNumber(limit?.context) || 128000;
		const maxTokens = asNumber(limit?.output) || 8192;

		const cost = asRecord(item.cost);
		const textCost = asRecord(cost?.text);
		const textInput = asRecord(textCost?.input);
		const textOutput = asRecord(textCost?.output);
		const textCache = asRecord(textInput?.cache);
		const explicitCache = asRecord(textCache?.explicit);
		const inputCost = asNumber(textInput?.price) ?? asNumber(cost?.input) ?? 0;
		const outputCost = asNumber(textOutput?.price) ?? asNumber(cost?.output) ?? 0;
		const cacheReadCost = asNumber(textCache?.read) ?? asNumber(cost?.cache_read) ?? 0;
		const cacheWriteCost =
			firstWritePrice(textCache?.write) ??
			firstWritePrice(explicitCache?.write) ??
			(Array.isArray(cost?.cache_write)
				? asNumber(asRecord(cost.cache_write[0])?.price)
				: asNumber(cost?.cache_write)) ??
			0;

		const reasoningCap = asRecord(capabilities?.reasoning);
		const reasoning = reasoningCap?.supported === true || item.reasoning === true || capabilities?.reasoning === true;
		const effortValues = Array.isArray(reasoningCap?.effort)
			? reasoningCap.effort.filter((value): value is string => typeof value === "string")
			: [];
		const thinkingLevelMap =
			reasoning && (api === "openai-responses" || (api === "openai-completions" && effortValues.length > 0))
				? buildEffortThinkingLevelMap(effortValues)
				: undefined;

		results.push({
			type: "chat",
			id,
			name,
			api,
			provider: "github-copilot",
			baseUrl: COPILOT_DEFAULT_BASE_URL,
			reasoning,
			...(thinkingLevelMap ? { thinkingLevelMap } : {}),
			input,
			cost: {
				input: inputCost,
				output: outputCost,
				cacheRead: cacheReadCost,
				cacheWrite: cacheWriteCost,
			},
			contextWindow,
			maxTokens,
			headers: { ...COPILOT_STATIC_HEADERS },
			...(api === "anthropic-messages"
				? { compat: { supportsStrictTools: true } }
				: api === "openai-responses"
					? { compat: { supportsStrictMode: true } }
					: {
							compat: {
								supportsStore: false,
								supportsStrictMode: true,
								supportsReasoningEffort: effortValues.length > 0,
							},
						}),
		});
	}
	return results;
}

function getCopilotBaseUrlFromCredential(credential: RefreshModelsContext["credential"]): string | undefined {
	if (credential?.type !== "oauth") return undefined;
	const match = credential.access.match(/proxy-ep=([^;]+)/);
	if (match) {
		return `https://${match[1].replace(/^proxy\./, "api.")}`;
	}
	if (typeof credential.enterpriseUrl === "string" && credential.enterpriseUrl.trim()) {
		const raw = credential.enterpriseUrl.trim();
		try {
			const host = (raw.includes("://") ? new URL(raw) : new URL(`https://${raw}`)).hostname;
			return `https://copilot-api.${host}`;
		} catch {
			return undefined;
		}
	}
	return COPILOT_DEFAULT_BASE_URL;
}

async function fetchCopilotAccountSynthesizedModels(
	context: RefreshModelsContext,
	knownIds: Set<string>,
): Promise<AnyModel[]> {
	if (context.credential?.type !== "oauth" || !context.credential.access) return [];
	const baseUrl = getCopilotBaseUrlFromCredential(context.credential);
	if (!baseUrl) return [];

	const response = await fetchWithRetry(
		`${baseUrl}/models`,
		{
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${context.credential.access}`,
				...COPILOT_STATIC_HEADERS,
				"X-GitHub-Api-Version": COPILOT_API_VERSION,
			},
			signal: context.signal,
		},
		{ attemptTimeoutMs: CATALOG_FETCH_TIMEOUT_MS },
	);
	if (!response.ok) return [];
	const payload: unknown = await response.json();
	const data = asRecord(payload)?.data;
	if (!Array.isArray(data)) return [];

	const allowPolicyFallback = baseUrl === COPILOT_DEFAULT_BASE_URL;
	const parsedItems = data.flatMap((rawItem) => {
		const item = asRecord(rawItem);
		const discovered = parseDiscoveredCopilotModel(rawItem);
		if (!item || !discovered) return [];
		return [
			{
				discovered,
				pickerEnabled: item.model_picker_enabled === true,
				policyState: asRecord(item.policy)?.state,
			},
		];
	});

	const pickerChat = parsedItems.filter(
		(entry) => entry.discovered.kind === "chat" && entry.pickerEnabled && entry.policyState !== "disabled",
	);
	const availableChat =
		pickerChat.length > 0 || !allowPolicyFallback
			? pickerChat
			: parsedItems.filter((entry) => entry.discovered.kind === "chat" && entry.policyState === "enabled");
	const availableClassifiers = parsedItems.filter(
		(entry) => entry.discovered.kind === "classifier" && entry.policyState !== "disabled",
	);

	const synthesized: AnyModel[] = [];
	for (const entry of [...availableChat, ...availableClassifiers]) {
		const key = `${entry.discovered.kind}\0${entry.discovered.id}`;
		if (knownIds.has(key)) continue;
		knownIds.add(key);
		synthesized.push(synthesizeCopilotModel(entry.discovered, COPILOT_DEFAULT_BASE_URL));
	}
	return synthesized;
}

/**
 * Refresh GitHub Copilot models from whitelisted upstream sources only:
 * 1. `https://models.dev/experimental/v2.0/api.json` for up-to-date metadata.
 * 2. Live `GET {copilotBaseUrl}/models` to synthesize newly enabled company models
 *    that are not yet listed in `models.dev` or the static catalog.
 */
export function withGitHubCopilotLiveCatalog(provider: Provider, localGeneratedAt?: number): Provider {
	let dynamicModels: readonly AnyModel[] = [];

	return {
		...provider,
		getModels: () =>
			mergeCopilotModels(
				provider.getModels(),
				dynamicModels.filter((model) => isModelType(model, "chat")),
			),
		getAllModels: () => mergeCopilotModels(provider.getAllModels?.() ?? provider.getModels(), dynamicModels),
		refreshModels: async (context) => {
			const stored = context.stored;
			const restored = (stored?.models ?? []).filter((model) => model.provider === provider.id);
			if (
				!(await context.publish({
					update: () => {
						dynamicModels = restored;
					},
				}))
			) {
				return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;
			// Self-heal caches written by the old v1 parser where every chat model had reasoning: false.
			const restoredChatModels = restored.filter((model) => isModelType(model, "chat"));
			const hasCorruptedReasoningCache =
				restoredChatModels.length > 0 && restoredChatModels.every((model) => !model.reasoning);
			if (
				!context.force &&
				!hasCorruptedReasoningCache &&
				stored?.checkedAt !== undefined &&
				stored.lastModified !== undefined &&
				Date.now() - stored.checkedAt < REMOTE_CATALOG_REFRESH_INTERVAL_MS
			) {
				return;
			}

			let modelsDevModels: AnyModel[] = restored;
			let etag = stored?.etag;
			let lastModified = stored?.lastModified ?? Date.now();
			let modelsDevFailed = false;

			try {
				const validator =
					!hasCorruptedReasoningCache && stored && stored.models.length > 0 ? stored.etag : undefined;
				const response = await fetchWithRetry(
					MODELS_DEV_API_URL,
					{
						headers: {
							accept: "application/json",
							...(validator ? { "if-none-match": validator } : {}),
						},
						signal: context.signal,
					},
					{ attemptTimeoutMs: CATALOG_FETCH_TIMEOUT_MS },
				);
				if (context.signal.aborted) return;
				if (response.status === 304 && stored) {
					modelsDevModels = restored;
				} else if (response.ok) {
					const parsed = parseModelsDevCopilotModels(await response.json());
					if (parsed.length > 0) {
						modelsDevModels = parsed;
						etag = response.headers.get("etag") ?? undefined;
						const parsedLastModified = Date.parse(response.headers.get("last-modified") ?? "");
						lastModified = Number.isNaN(parsedLastModified) ? Date.now() : parsedLastModified;
					}
				} else {
					modelsDevFailed = true;
				}
			} catch {
				modelsDevFailed = true;
			}

			if (context.signal.aborted) return;

			const baseline = provider.getAllModels?.() ?? provider.getModels();
			const knownIds = new Set(
				[...baseline, ...modelsDevModels].map((model) => `${getModelType(model)}\0${model.id}`),
			);

			let synthesized: AnyModel[] = [];
			try {
				synthesized = await fetchCopilotAccountSynthesizedModels(context, knownIds);
			} catch {
				// Best-effort: Copilot /models may be unavailable if unauthenticated or offline.
			}
			if (context.signal.aborted) return;

			if (modelsDevFailed && synthesized.length === 0 && restored.length === 0) {
				return;
			}

			const combined = mergeModels(modelsDevModels, synthesized);
			const effectiveLastModified =
				localGeneratedAt !== undefined && lastModified <= localGeneratedAt ? localGeneratedAt + 1 : lastModified;
			const entry: ModelsStoreEntry = {
				models: combined,
				checkedAt: Date.now(),
				lastModified: effectiveLastModified,
				etag,
			};
			await context.publish({
				persist: entry,
				update: () => {
					dynamicModels = combined;
				},
			});
		},
	};
}

interface OpenRouterGatewayModelItem extends OpenRouterModel {
	name?: string;
	supported_parameters?: string[];
	endpoints?: string[];
	architecture?: { modality?: string; input_modalities?: string[]; output_modalities?: string[] };
}

function parseOpenRouterModalities(values: string[] | undefined): ("text" | "image")[] {
	const result: ("text" | "image")[] = [];
	for (const value of values ?? []) {
		if ((value === "text" || value === "image") && !result.includes(value)) result.push(value);
	}
	return result.length > 0 ? result : ["text"];
}

function parseOpenRouterGatewayModels(
	listed: readonly OpenRouterGatewayModelItem[],
	imageListed: readonly OpenRouterGatewayModelItem[],
	decisionListed: readonly OpenRouterGatewayModelItem[],
	rootUrl: string,
): AnyModel[] {
	const result: AnyModel[] = [];
	for (const model of listed) {
		if (typeof model.id !== "string" || !model.id) continue;
		if (!model.supported_parameters?.includes("tools")) continue;
		const input: ("text" | "image")[] = ["text"];
		if (model.architecture?.modality?.includes("image")) input.push("image");
		const useAnthropicMessages = /^~?anthropic\//.test(model.id) && !model.id.endsWith(":batch");
		const api = useAnthropicMessages ? "anthropic-messages" : "openai-completions";
		const chatModel: Model<"anthropic-messages" | "openai-completions"> = {
			type: "chat",
			id: model.id,
			name: typeof model.name === "string" && model.name.trim() ? model.name.trim() : model.id,
			api,
			provider: "openrouter",
			baseUrl: resolveOpenRouterApiBaseUrl(api, rootUrl),
			reasoning: model.supported_parameters?.includes("reasoning") || false,
			input,
			cost: openRouterCost(model.pricing),
			contextWindow: model.top_provider?.context_length || model.context_length || 4096,
			maxTokens: model.top_provider?.max_completion_tokens || 4096,
			...(api === "openai-completions"
				? {
						compat: {
							thinkingFormat: "openrouter",
							supportsStrictMode: true,
							...(/^~?anthropic\//.test(model.id) ? { cacheControlFormat: "anthropic" as const } : {}),
							sendSessionAffinityHeaders: true,
						},
					}
				: {}),
		};
		result.push(chatModel);
	}

	const seenImages = new Set<string>();
	for (const model of imageListed) {
		if (typeof model.id !== "string" || !model.id || seenImages.has(model.id)) continue;
		const output = parseOpenRouterModalities(model.architecture?.output_modalities);
		if (!output.includes("image")) continue;
		seenImages.add(model.id);
		// Same rule as the catalog build (packages/ai/catalog/sources/openrouter.ts): models served only by
		// `POST /images` use `openrouter-images`, the rest the chat completions image API.
		const api =
			model.endpoints?.includes("/api/v1/images") && !model.endpoints.includes("/api/v1/chat/completions")
				? "openrouter-images"
				: "openrouter-chat-images";
		const imageModel: ImageModel<"openrouter-chat-images" | "openrouter-images"> = {
			type: "image",
			id: model.id,
			name: typeof model.name === "string" && model.name.trim() ? model.name.trim() : model.id,
			api,
			provider: "openrouter",
			baseUrl: resolveOpenRouterApiBaseUrl(api, rootUrl),
			input: parseOpenRouterModalities(model.architecture?.input_modalities),
			output,
			cost: openRouterImageCost(model.pricing),
		};
		result.push(imageModel);
	}

	const seenClassifiers = new Set<string>();
	for (const model of decisionListed) {
		if (typeof model.id !== "string" || !model.id || seenClassifiers.has(model.id)) continue;
		if (!model.architecture?.output_modalities?.includes("decisions")) continue;
		seenClassifiers.add(model.id);
		const classifierModel: ClassifierModel<"typesafe-system-one"> = {
			type: "classifier",
			id: model.id,
			name: typeof model.name === "string" && model.name.trim() ? model.name.trim() : model.id,
			api: "typesafe-system-one",
			provider: "openrouter",
			baseUrl: resolveOpenRouterApiBaseUrl("typesafe-system-one", rootUrl),
			input: parseOpenRouterModalities(model.architecture?.input_modalities),
			cost: openRouterCost(model.pricing),
			contextWindow: model.top_provider?.context_length || model.context_length || 4096,
			compat: { imageInput: "state-image-urls", sendImageOptInHeader: false },
		};
		result.push(classifierModel);
	}

	return result;
}

async function fetchOpenRouterGatewayList(
	v1Url: string,
	query: string,
	headers: Record<string, string>,
	signal: AbortSignal,
): Promise<OpenRouterGatewayModelItem[]> {
	const response = await fetchWithRetry(
		`${v1Url}/models${query}`,
		{
			headers: { accept: "application/json", ...headers },
			signal,
		},
		{ attemptTimeoutMs: CATALOG_FETCH_TIMEOUT_MS },
	);
	if (!response.ok) return [];
	const body: unknown = await response.json();
	const data = asRecord(body)?.data;
	return Array.isArray(data) ? (data as OpenRouterGatewayModelItem[]) : [];
}

/** Replaces the catalog with a credential-specific model list. */
export type PersonalizeCatalog = (
	catalog: readonly AnyModel[],
	context: RefreshModelsContext,
) => Promise<readonly AnyModel[]>;

/**
 * Rewrite a saved OpenRouter list from pi 1.7.0 or older, where `openrouter-images` meant the chat
 * completions image API, to `openrouter-chat-images`. `openrouter-images` now means `POST /images`,
 * so a stale list would send chat-only image models there until the next network refresh, which
 * print mode never runs. A list saved after the rename always holds `openrouter-chat-images` models,
 * so a list with image models but none of those is old. Remove once `MINIMUM_PI_VERSION` passes 1.7.x.
 */
function migrateOpenRouterChatImageApi(models: readonly AnyModel[]): readonly AnyModel[] {
	if (!models.some((model) => model.api === "openrouter-images")) return models;
	if (models.some((model) => model.api === "openrouter-chat-images")) return models;
	return models.map((model) =>
		model.api === "openrouter-images" ? { ...model, api: "openrouter-chat-images" } : model,
	);
}

/**
 * Refresh OpenRouter models directly through the configured Cloudflare AI Gateway
 * (`{gatewayRoot}/v1/models` + optional `/v1/models/user` personalization), with local
 * `ModelsStore` caching and static fallback. Never contacts `pi.dev`.
 */
export function withOpenRouterLiveCatalog(provider: Provider, personalize: PersonalizeCatalog): Provider {
	let personalModels: readonly AnyModel[] = [];
	const builtinModels = (): readonly AnyModel[] => provider.getAllModels?.() ?? provider.getModels();
	const getAllModels = (): readonly AnyModel[] => (personalModels.length > 0 ? personalModels : builtinModels());

	return {
		...provider,
		getModels: () => getAllModels().filter((model) => isModelType(model, "chat")),
		getAllModels,
		refreshModels: async (context) => {
			const stored = context.stored;
			const restored = migrateOpenRouterChatImageApi(
				(stored?.models ?? []).filter((model) => model.provider === provider.id),
			);
			if (
				!(await context.publish({
					update: () => {
						personalModels = restored;
					},
				}))
			) {
				return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;
			if (
				!context.force &&
				stored?.checkedAt !== undefined &&
				restored.length > 0 &&
				Date.now() - stored.checkedAt < REMOTE_CATALOG_REFRESH_INTERVAL_MS
			) {
				return;
			}

			const credentialEnv = context.credential?.type === "api_key" ? context.credential.env : undefined;
			const apiKey =
				context.credential?.type === "oauth"
					? context.credential.access
					: context.credential?.key?.trim() || undefined;
			const rootUrl = resolveOpenRouterRootUrl(credentialEnv, context.baseUrl);
			const v1Url = `${rootUrl}/v1`;
			const headers = buildOpenRouterGatewayHeaders({ apiKey, env: credentialEnv });

			let remote: readonly AnyModel[] = [];
			try {
				const [listed, imageListed, decisionListed] = await Promise.all([
					fetchOpenRouterGatewayList(v1Url, "", headers, context.signal),
					fetchOpenRouterGatewayList(v1Url, "?output_modalities=image", headers, context.signal),
					fetchOpenRouterGatewayList(v1Url, "?output_modalities=decisions", headers, context.signal),
				]);
				if (context.signal.aborted) return;
				remote = parseOpenRouterGatewayModels(listed, imageListed, decisionListed, rootUrl);
			} catch {
				// Fall back to built-in catalog when gateway /models is unreachable.
			}

			const merged = mergeModels(builtinModels(), remote);
			let personalized: readonly AnyModel[] = merged;
			try {
				personalized = await personalize(merged, context);
			} catch {
				// If /models/user fails, keep the gateway/static catalog instead of wiping models.
				personalized = merged;
			}
			if (context.signal.aborted) return;
			await context.publish({
				persist: { models: personalized, checkedAt: Date.now() },
				update: () => {
					personalModels = personalized;
				},
			});
		},
	};
}
