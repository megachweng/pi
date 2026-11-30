import type { ClassifierModel, Model } from "../types.ts";

export type GitHubCopilotChatApi = "anthropic-messages" | "openai-completions" | "openai-responses";
export type GitHubCopilotClassifierApi = "openai-decisions" | "typesafe-system-one";
export type SynthesizedCopilotModel = Model<GitHubCopilotChatApi> | ClassifierModel<GitHubCopilotClassifierApi>;

export const COPILOT_DEFAULT_BASE_URL = "https://api.individual.githubcopilot.com";

export const COPILOT_STATIC_HEADERS = {
	"User-Agent": "GitHubCopilotChat/0.35.0",
	"Editor-Version": "vscode/1.107.0",
	"Editor-Plugin-Version": "copilot-chat/0.35.0",
	"Copilot-Integration-Id": "vscode-chat",
} as const;

export interface DiscoveredCopilotModel {
	id: string;
	name: string;
	kind: "chat" | "classifier";
	api: "anthropic-messages" | "openai-completions" | "openai-responses" | "openai-decisions" | "typesafe-system-one";
	reasoning: boolean;
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function asPositiveNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Determine the Copilot wire API from model ID and optional `supported_endpoints`. */
export function inferCopilotChatApi(
	modelId: string,
	supportedEndpoints?: readonly string[],
): "anthropic-messages" | "openai-completions" | "openai-responses" {
	if (supportedEndpoints && supportedEndpoints.length > 0) {
		const hasMessages = supportedEndpoints.some((ep) => ep === "/v1/messages" || ep.endsWith("/messages"));
		const hasResponses = supportedEndpoints.some((ep) => ep === "/responses" || ep.endsWith("/responses"));
		const hasCompletions = supportedEndpoints.some(
			(ep) => ep === "/chat/completions" || ep.endsWith("/chat/completions"),
		);
		if (hasMessages && /^claude-/.test(modelId)) return "anthropic-messages";
		if (hasResponses && !hasCompletions) return "openai-responses";
		if (hasResponses && /^(gpt-|grok-|oswe|mai-)/.test(modelId)) return "openai-responses";
		if (hasCompletions) return "openai-completions";
		if (hasMessages) return "anthropic-messages";
	}
	if (/^claude-(haiku|sonnet|opus|fable)-[45]([.-]|$)/.test(modelId)) return "anthropic-messages";
	if (/^(gpt-|grok-|oswe|mai-)/.test(modelId)) return "openai-responses";
	return "openai-completions";
}

function inferCopilotReasoning(modelId: string, supports: Record<string, unknown> | undefined): boolean {
	if (
		supports?.adaptive_thinking === true ||
		typeof supports?.max_thinking_budget === "number" ||
		supports?.reasoning_effort === true ||
		Array.isArray(supports?.reasoning_effort)
	) {
		return true;
	}
	return /^(o[134]|gpt-[56]|claude-(sonnet|opus|fable|haiku)-[45]|gemini-(2\.5|[34])|grok-)/.test(modelId);
}

/** Parse one raw item from GitHub Copilot's `GET /models` response into a discovered descriptor. */
export function parseDiscoveredCopilotModel(rawItem: unknown): DiscoveredCopilotModel | undefined {
	const item = asRecord(rawItem);
	const id = item?.id;
	if (!item || typeof id !== "string" || !id.trim()) return undefined;

	const capabilities = asRecord(item.capabilities);
	const supports = asRecord(capabilities?.supports);
	const limits = asRecord(capabilities?.limits);
	const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : id;
	const input: ("text" | "image")[] = supports?.vision === true ? ["text", "image"] : ["text"];
	const contextWindow =
		asPositiveNumber(limits?.max_context_window_tokens) ?? asPositiveNumber(limits?.max_prompt_tokens) ?? 128000;
	const maxTokens = asPositiveNumber(limits?.max_output_tokens) ?? 16384;

	if (capabilities?.type === "decisions") {
		const supportedEndpoints = Array.isArray(item.supported_endpoints)
			? item.supported_endpoints.filter((entry): entry is string => typeof entry === "string")
			: undefined;
		const isSystemOne =
			supportedEndpoints?.some((ep) => ep.includes("systemone")) || id.toLowerCase().includes("microsoft-decision");
		return {
			id,
			name,
			kind: "classifier",
			api: isSystemOne ? "typesafe-system-one" : "openai-decisions",
			reasoning: false,
			input,
			contextWindow,
			maxTokens,
		};
	}

	if (supports?.tool_calls === false) return undefined;

	const supportedEndpoints = Array.isArray(item.supported_endpoints)
		? item.supported_endpoints.filter((entry): entry is string => typeof entry === "string")
		: undefined;
	const api = inferCopilotChatApi(id, supportedEndpoints);

	return {
		id,
		name,
		kind: "chat",
		api,
		reasoning: inferCopilotReasoning(id, supports),
		input,
		contextWindow,
		maxTokens,
	};
}

/** Synthesize a runnable pi-ai Model from a discovered Copilot `/models` descriptor. */
export function synthesizeCopilotModel(
	discovered: DiscoveredCopilotModel,
	baseUrl: string = COPILOT_DEFAULT_BASE_URL,
): SynthesizedCopilotModel {
	if (discovered.kind === "classifier") {
		const classifier: ClassifierModel<GitHubCopilotClassifierApi> = {
			type: "classifier",
			id: discovered.id,
			name: discovered.name,
			api: discovered.api === "typesafe-system-one" ? "typesafe-system-one" : "openai-decisions",
			provider: "github-copilot",
			baseUrl,
			input: discovered.input,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: discovered.contextWindow,
			headers: { ...COPILOT_STATIC_HEADERS },
		};
		return classifier;
	}

	const api: GitHubCopilotChatApi =
		discovered.api === "anthropic-messages" ||
		discovered.api === "openai-responses" ||
		discovered.api === "openai-completions"
			? discovered.api
			: "openai-completions";

	const model: Model<GitHubCopilotChatApi> = {
		type: "chat",
		id: discovered.id,
		name: discovered.name,
		api,
		provider: "github-copilot",
		baseUrl,
		reasoning: discovered.reasoning,
		input: discovered.input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: discovered.contextWindow,
		maxTokens: discovered.maxTokens,
		headers: { ...COPILOT_STATIC_HEADERS },
		...(api === "anthropic-messages"
			? { compat: { supportsStrictTools: true } }
			: api === "openai-responses"
				? { compat: { supportsStrictMode: true } }
				: { compat: { supportsStore: false, supportsStrictMode: true } }),
	};
	return model;
}

/** Validate a stored `discoveredModels` array read back from `auth.json`. */
export function readDiscoveredCopilotModels(value: unknown): DiscoveredCopilotModel[] {
	if (!Array.isArray(value)) return [];
	const result: DiscoveredCopilotModel[] = [];
	for (const entry of value) {
		const rec = asRecord(entry);
		if (!rec || typeof rec.id !== "string" || typeof rec.name !== "string") continue;
		const rawKind = rec.kind ?? rec.type;
		if (rawKind !== "chat" && rawKind !== "classifier") continue;
		if (
			rec.api !== "anthropic-messages" &&
			rec.api !== "openai-completions" &&
			rec.api !== "openai-responses" &&
			rec.api !== "openai-decisions" &&
			rec.api !== "typesafe-system-one"
		) {
			continue;
		}
		const input = Array.isArray(rec.input)
			? rec.input.filter((item): item is "text" | "image" => item === "text" || item === "image")
			: ["text" as const];
		result.push({
			id: rec.id,
			name: rec.name,
			kind: rawKind,
			api: rec.api,
			reasoning: rec.reasoning === true,
			input: input.length > 0 ? input : ["text"],
			contextWindow: asPositiveNumber(rec.contextWindow) ?? 128000,
			maxTokens: asPositiveNumber(rec.maxTokens) ?? 16384,
		});
	}
	return result;
}
