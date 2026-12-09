import type { ProviderEnv } from "../types.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";

export const OPENROUTER_API_KEY_ENV = "OPENROUTER_API_KEY";
export const OPENROUTER_BASE_URL_ENV = "OPENROUTER_BASE_URL";
export const CLOUDFLARE_ACCOUNT_ID_ENV = "CLOUDFLARE_ACCOUNT_ID";
export const CLOUDFLARE_GATEWAY_ID_ENV = "CLOUDFLARE_GATEWAY_ID";
export const CLOUDFLARE_AIG_TOKEN_ENV = "CLOUDFLARE_AIG_TOKEN";

export const DEFAULT_OPENROUTER_ROOT_URL = "https://openrouter.ai/api";
export const DEFAULT_OPENROUTER_V1_URL = `${DEFAULT_OPENROUTER_ROOT_URL}/v1`;

/**
 * Normalize an OpenRouter base URL into its root URL without trailing slashes or `/v1`.
 *
 * Examples:
 * - `https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter/v1` -> `.../openrouter`
 * - `https://gateway.ai.cloudflare.com/v1/acc/gw/openrouter` -> `.../openrouter`
 * - `https://openrouter.ai/api/v1` -> `https://openrouter.ai/api`
 */
export function normalizeOpenRouterRootUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim().replace(/\/+$/u, "");
	return trimmed.replace(/\/v1$/u, "");
}

/** Whether a model's baseUrl is still the built-in OpenRouter placeholder default. */
export function isDefaultOpenRouterBaseUrl(baseUrl: string): boolean {
	const normalized = normalizeOpenRouterRootUrl(baseUrl);
	return normalized === DEFAULT_OPENROUTER_ROOT_URL;
}

/**
 * Resolve the OpenRouter gateway root URL (without trailing `/v1`) from an explicit
 * override, `OPENROUTER_BASE_URL`, or `CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_GATEWAY_ID`.
 */
export function resolveOpenRouterRootUrl(env?: ProviderEnv, overrideBaseUrl?: string): string {
	const explicit = overrideBaseUrl?.trim();
	if (explicit && !isDefaultOpenRouterBaseUrl(explicit)) {
		return normalizeOpenRouterRootUrl(explicit);
	}

	const envBaseUrl = getProviderEnvValue(OPENROUTER_BASE_URL_ENV, env)?.trim();
	if (envBaseUrl) {
		return normalizeOpenRouterRootUrl(envBaseUrl);
	}

	const accountId = getProviderEnvValue(CLOUDFLARE_ACCOUNT_ID_ENV, env)?.trim();
	const gatewayId = getProviderEnvValue(CLOUDFLARE_GATEWAY_ID_ENV, env)?.trim();
	if (accountId && gatewayId) {
		return `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(accountId)}/${encodeURIComponent(gatewayId)}/openrouter`;
	}

	return DEFAULT_OPENROUTER_ROOT_URL;
}

/**
 * Resolve the per-API OpenRouter base URL from a gateway root URL:
 * - `anthropic-messages`: `{rootUrl}` (Anthropic SDK appends `/v1/messages`)
 * - all other APIs (`openai-completions`, `openrouter-chat-images`, `openrouter-images`, `typesafe-system-one`): `{rootUrl}/v1`
 */
export function resolveOpenRouterApiBaseUrl(api: string, rootUrl: string): string {
	const normalizedRoot = normalizeOpenRouterRootUrl(rootUrl);
	return api === "anthropic-messages" ? normalizedRoot : `${normalizedRoot}/v1`;
}

/** Resolve the OpenRouter `/v1` base URL for REST endpoints like `/models` and `/models/user`. */
export function resolveOpenRouterV1Url(env?: ProviderEnv, overrideBaseUrl?: string): string {
	return `${resolveOpenRouterRootUrl(env, overrideBaseUrl)}/v1`;
}

/** Build optional request headers for OpenRouter / Cloudflare AI Gateway requests. */
export function buildOpenRouterGatewayHeaders(options?: {
	apiKey?: string;
	cfAigToken?: string;
	env?: ProviderEnv;
}): Record<string, string> {
	const headers: Record<string, string> = {};
	const apiKey = options?.apiKey?.trim() || getProviderEnvValue(OPENROUTER_API_KEY_ENV, options?.env)?.trim();
	const cfAigToken =
		options?.cfAigToken?.trim() || getProviderEnvValue(CLOUDFLARE_AIG_TOKEN_ENV, options?.env)?.trim();
	if (apiKey) headers.authorization = `Bearer ${apiKey}`;
	if (cfAigToken) headers["cf-aig-authorization"] = `Bearer ${cfAigToken}`;
	return headers;
}
