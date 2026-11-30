// Every built-in provider catalog for pi-lite.

import type { ProviderDefinition } from "../define.ts";
import githubCopilot from "./github-copilot.ts";
import openrouter from "./openrouter.ts";

export const PROVIDERS: readonly ProviderDefinition[] = [githubCopilot, openrouter];
