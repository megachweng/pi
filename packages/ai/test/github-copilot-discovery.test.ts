import { describe, expect, it } from "vitest";
import { githubCopilotProvider } from "../src/providers/github-copilot.ts";
import {
	inferCopilotChatApi,
	parseDiscoveredCopilotModel,
	synthesizeCopilotModel,
} from "../src/providers/github-copilot-discovery.ts";

describe("GitHub Copilot dynamic model discovery & synthesis", () => {
	it("infers wire API from supported_endpoints and model IDs", () => {
		expect(inferCopilotChatApi("claude-sonnet-5.9", ["/v1/messages"])).toBe("anthropic-messages");
		expect(inferCopilotChatApi("gpt-7-preview", ["/responses"])).toBe("openai-responses");
		expect(inferCopilotChatApi("gemini-5-pro", ["/chat/completions"])).toBe("openai-completions");
		expect(inferCopilotChatApi("claude-opus-5.5")).toBe("anthropic-messages");
		expect(inferCopilotChatApi("gpt-6-sol")).toBe("openai-responses");
	});

	it("parses and synthesizes a newly enabled company Copilot model", () => {
		const discovered = parseDiscoveredCopilotModel({
			id: "claude-opus-9.9-company",
			name: "Claude Opus 9.9 Company",
			model_picker_enabled: true,
			supported_endpoints: ["/v1/messages"],
			capabilities: {
				type: "chat",
				limits: {
					max_context_window_tokens: 500000,
					max_output_tokens: 64000,
				},
				supports: {
					tool_calls: true,
					vision: true,
					adaptive_thinking: true,
				},
			},
		});
		expect(discovered).toBeDefined();
		expect(discovered?.kind).toBe("chat");
		expect(discovered?.api).toBe("anthropic-messages");
		expect(discovered?.contextWindow).toBe(500000);
		expect(discovered?.maxTokens).toBe(64000);
		expect(discovered?.input).toEqual(["text", "image"]);
		expect(discovered?.reasoning).toBe(true);

		const model = synthesizeCopilotModel(discovered!);
		expect(model.provider).toBe("github-copilot");
		expect(model.id).toBe("claude-opus-9.9-company");
		expect(model.api).toBe("anthropic-messages");
	});

	it("synthesizes unknown account-enabled models via filterModels while preserving catalog entries", () => {
		const provider = githubCopilotProvider();
		const staticModels = provider.getModels();
		const knownModel = staticModels[0];
		expect(knownModel).toBeDefined();

		const filtered = provider.filterModels?.(staticModels, {
			type: "oauth",
			refresh: "gho_refresh",
			access: "tid=1;proxy-ep=proxy.enterprise.githubcopilot.com",
			expires: Date.now() + 60_000,
			availableModelIds: [knownModel.id, "brand-new-corp-gpt-7"],
			discoveredModels: [
				{
					id: "brand-new-corp-gpt-7",
					name: "Brand New Corp GPT-7",
					kind: "chat",
					api: "openai-responses",
					reasoning: true,
					input: ["text", "image"],
					contextWindow: 400000,
					maxTokens: 32768,
				},
			],
		});

		expect(filtered?.map((m) => m.id)).toEqual([knownModel.id, "brand-new-corp-gpt-7"]);
		const synthesized = filtered?.find((m) => m.id === "brand-new-corp-gpt-7");
		expect(synthesized?.api).toBe("openai-responses");
		expect(synthesized?.contextWindow).toBe(400000);
	});
});
