import { registerBundledOAuthFlowLoaders } from "./auth/oauth/load.ts";

/**
 * Registers OAuth flow loaders with literal dynamic imports, for Node bundles
 * that split at dynamic imports (esbuild `splitting`).
 */
export function registerLazyOAuthFlows(): void {
	registerBundledOAuthFlowLoaders({
		githubCopilot: async () => (await import("./auth/oauth/github-copilot.ts")).githubCopilotOAuth,
	});
}
