import { Agent } from "@earendil-works/pi-agent-core";
import { createModels } from "@earendil-works/pi-ai";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";

const models = createModels();
models.setProvider(githubCopilotProvider());
const model = models.getModel("github-copilot", "gpt-4o");
if (!model) throw new Error("GitHub Copilot smoke-test model not found");

export const agent = new Agent({
	initialState: { model },
	streamFn: models.streamSimple.bind(models),
});
