import { anthropicMessagesApi } from "../api/anthropic-messages.lazy.ts";
import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { openAIDecisionsApi } from "../api/openai-decisions.lazy.ts";
import { openAIResponsesApi } from "../api/openai-responses.lazy.ts";
import { typesafeSystemOneApi } from "../api/typesafe-system-one.lazy.ts";
import { envApiKeyAuth, lazyOAuth } from "../auth/helpers.ts";
import { loadGitHubCopilotOAuth } from "../auth/oauth/load.ts";
import type { Credential } from "../auth/types.ts";
import { createProvider, isModelType, type Provider, type ProviderModel } from "../models.ts";
import type { Model, ProviderClassifier } from "../types.ts";
import { GITHUB_COPILOT_CLASSIFIER_MODELS, GITHUB_COPILOT_MODELS } from "./github-copilot.models.ts";
import {
	COPILOT_DEFAULT_BASE_URL,
	type GitHubCopilotChatApi,
	readDiscoveredCopilotModels,
	synthesizeCopilotModel,
} from "./github-copilot-discovery.ts";

type GitHubCopilotApi = GitHubCopilotChatApi;

/**
 * Copilot serves its classifier APIs under `/v1` (`/v1/systemone`, `/v1/decisions`), while its chat APIs have
 * no version prefix. The login replaces the catalog base URL with the account's endpoint, so the prefix is added
 * per request.
 */
function copilotV1(classifier: ProviderClassifier): ProviderClassifier {
	return {
		classify: (model, context, options) =>
			classifier.classify({ ...model, baseUrl: `${model.baseUrl.replace(/\/+$/u, "")}/v1` }, context, options),
	};
}

/**
 * The model IDs the OAuth login recorded from the account's `/models` catalog under `key`, or undefined when
 * the credential has no such list (API key auth, or a login from before the list was recorded).
 */
function accountModelIds(
	credential: Credential | undefined,
	key: "availableModelIds" | "availableClassifierModelIds",
): Set<string> | undefined {
	if (credential?.type !== "oauth") return undefined;
	// Stored credentials are read from auth.json.
	const ids = credential[key];
	if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return undefined;
	return new Set(ids);
}

/**
 * Filter known models by the account's available IDs and synthesize entries for any newly
 * released Copilot models returned by `/models` that are not yet in the static/models.dev catalog.
 */
function filterAndSynthesizeChatModels(
	models: readonly Model<GitHubCopilotApi>[],
	credential: Credential | undefined,
): readonly Model<GitHubCopilotApi>[] {
	const available = accountModelIds(credential, "availableModelIds");
	if (!available) return models;
	const filtered = models.filter((model) => available.has(model.id));
	if (credential?.type !== "oauth") return filtered;

	const existingIds = new Set(filtered.map((model) => model.id));
	const discovered = readDiscoveredCopilotModels(credential.discoveredModels);
	const synthesized: Model<GitHubCopilotApi>[] = [];
	for (const entry of discovered) {
		if (entry.kind !== "chat" || !available.has(entry.id) || existingIds.has(entry.id)) continue;
		const model = synthesizeCopilotModel(entry, COPILOT_DEFAULT_BASE_URL);
		if (isModelType(model, "chat")) {
			existingIds.add(model.id);
			synthesized.push(model as Model<GitHubCopilotApi>);
		}
	}
	return synthesized.length > 0 ? [...filtered, ...synthesized] : filtered;
}

function filterAndSynthesizeAllModels(
	models: readonly ProviderModel<GitHubCopilotApi>[],
	credential: Credential | undefined,
): readonly ProviderModel<GitHubCopilotApi>[] {
	const chat = accountModelIds(credential, "availableModelIds");
	const classifiers = accountModelIds(credential, "availableClassifierModelIds");
	const filtered = models.filter((model) => {
		const available = isModelType(model, "classifier") ? classifiers : chat;
		return !available || available.has(model.id);
	});
	if (credential?.type !== "oauth") return filtered;

	const existingChat = new Set(filtered.filter((m) => isModelType(m, "chat")).map((m) => m.id));
	const existingClassifier = new Set(filtered.filter((m) => isModelType(m, "classifier")).map((m) => m.id));
	const discovered = readDiscoveredCopilotModels(credential.discoveredModels);
	const synthesized: ProviderModel<GitHubCopilotApi>[] = [];
	for (const entry of discovered) {
		if (entry.kind === "chat") {
			if (chat && !chat.has(entry.id)) continue;
			if (existingChat.has(entry.id)) continue;
			existingChat.add(entry.id);
			synthesized.push(synthesizeCopilotModel(entry, COPILOT_DEFAULT_BASE_URL));
		} else {
			if (classifiers && !classifiers.has(entry.id)) continue;
			if (existingClassifier.has(entry.id)) continue;
			existingClassifier.add(entry.id);
			synthesized.push(synthesizeCopilotModel(entry, COPILOT_DEFAULT_BASE_URL));
		}
	}
	return synthesized.length > 0 ? [...filtered, ...synthesized] : filtered;
}

export function githubCopilotProvider(): Provider<GitHubCopilotApi> {
	return createProvider<GitHubCopilotApi>({
		id: "github-copilot",
		name: "GitHub Copilot",
		baseUrl: COPILOT_DEFAULT_BASE_URL,
		auth: {
			apiKey: envApiKeyAuth("GitHub Copilot token", ["COPILOT_GITHUB_TOKEN"]),
			oauth: lazyOAuth({ name: "GitHub Copilot", isSubscription: true, load: loadGitHubCopilotOAuth }),
		},
		models: [...Object.values(GITHUB_COPILOT_MODELS), ...Object.values(GITHUB_COPILOT_CLASSIFIER_MODELS)],
		filterModels: filterAndSynthesizeChatModels,
		// Decision models are absent from the account's picker catalog, so the login records them separately.
		filterAllModels: filterAndSynthesizeAllModels,
		api: {
			"anthropic-messages": anthropicMessagesApi(),
			"openai-completions": openAICompletionsApi(),
			"openai-responses": openAIResponsesApi(),
		},
		classifiers: {
			"openai-decisions": copilotV1(openAIDecisionsApi()),
			"typesafe-system-one": copilotV1(typesafeSystemOneApi()),
		},
	});
}
