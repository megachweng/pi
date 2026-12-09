// esbuild options and build steps shared by the coding-agent bundle and the pi-lite portable SDK build.

import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const codingAgentDistDir = join(repoRoot, "packages", "coding-agent", "dist");
const aiDistDir = join(repoRoot, "packages", "ai", "dist");
const banner = {
	js: 'import { createRequire as __piCreateRequire } from "node:module"; const require = __piCreateRequire(import.meta.url);',
};
const allowedExternalPackages = new Set([
	"@silvia-odwyer/photon-node",
	"jiti",
	// Optional native accelerators. Their callers fall back to JavaScript when absent.
	"bufferutil",
	"utf-8-validate",
	// Optional native proxy authentication. Its caller reports an install hint when absent.
	"kerberos",
	// Optional debug output coloring.
	"supports-color",
]);

const lazyJitiPlugin = {
	name: "lazy-jiti-transform",
	setup(build) {
		build.onResolve({ filter: /^jiti\/static$/ }, () => ({
			namespace: "lazy-jiti",
			path: "jiti/static",
		}));
		build.onLoad({ filter: /.*/, namespace: "lazy-jiti" }, () => ({
			contents: `
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let createJitiImpl;

export function createJiti(...args) {
	createJitiImpl ??= require("jiti").createJiti;
	return createJitiImpl(...args);
}
`,
			loader: "js",
		}));
	},
};

const httpsProxyAgentNamedExportPlugin = {
	name: "https-proxy-agent-named-export",
	setup(build) {
		build.onResolve({ filter: /^https-proxy-agent$/ }, (args) => {
			if (args.kind !== "dynamic-import") return undefined;
			return {
				namespace: "https-proxy-agent-named-export",
				path: args.path,
			};
		});
		build.onLoad(
			{
				filter: /^https-proxy-agent$/,
				namespace: "https-proxy-agent-named-export",
			},
			() => ({
				contents: 'export { HttpsProxyAgent } from "https-proxy-agent";',
				loader: "js",
				resolveDir: repoRoot,
			}),
		);
	},
};

export function commonBuildOptions() {
	return {
		absWorkingDir: repoRoot,
		banner,
		bundle: true,
		define: { PI_BUNDLED_NODE: "true" },
		external: ["@silvia-odwyer/photon-node"],
		format: "esm",
		legalComments: "none",
		logLevel: "warning",
		metafile: true,
		minifySyntax: true,
		minifyWhitespace: true,
		platform: "node",
		plugins: [lazyJitiPlugin, httpsProxyAgentNamedExportPlugin],
		sourcemap: false,
		target: "node22.19",
		tsconfigRaw: { compilerOptions: {} },
	};
}

export function validateExternalImports(metafiles) {
	const unexpected = new Set();
	for (const metafile of metafiles) {
		for (const input of Object.values(metafile.inputs)) {
			for (const imported of input.imports) {
				if (!imported.external || isBuiltin(imported.path) || allowedExternalPackages.has(imported.path)) {
					continue;
				}
				unexpected.add(imported.path);
			}
		}
	}
	if (unexpected.size > 0) {
		throw new Error(`Bundle left unexpected external imports: ${Array.from(unexpected).sort().join(", ")}`);
	}
}


function findContainingOutput(metafile, inputSuffix) {
	for (const [outputPath, output] of Object.entries(metafile.outputs)) {
		if (Object.keys(output.inputs).some((inputPath) => inputPath.replaceAll("\\", "/").endsWith(inputSuffix))) {
			return resolve(repoRoot, outputPath);
		}
	}
	throw new Error(`Could not locate bundled output containing ${inputSuffix}`);
}

/**
 * Emit the files a code-split build loads by a computed URL next to its chunks: the GitHub Copilot
 * OAuth flow (load.ts), the image resize worker (image-resize.ts) and the codemode worker (config.ts).
 * esbuild cannot follow those imports, so every build that contains the loaders must call this with
 * its metafile; otherwise they fail at runtime with a missing module error. Returns the metafiles.
 */
export async function buildLazyRuntimeFiles(mainMetafile) {
	const lazyEntryPoints = {
		"github-copilot": join(aiDistDir, "auth", "oauth", "github-copilot.js"),
		"image-resize-worker": join(codingAgentDistDir, "utils", "image-resize-worker.js"),
	};
	const codemodeWorkerEntry = join(codingAgentDistDir, "extensions", "codemode", "worker.js");
	for (const entry of [...Object.values(lazyEntryPoints), codemodeWorkerEntry]) {
		if (!existsSync(entry)) {
			throw new Error(`Bundle input is missing: ${relative(repoRoot, entry)}. Build the workspace packages first.`);
		}
	}

	// Every OAuth flow loaded through importOAuthModule() must have a lazy entry.
	const oauthLoadSource = readFileSync(join(repoRoot, "packages", "ai", "src", "auth", "oauth", "load.ts"), "utf8");
	for (const match of oauthLoadSource.matchAll(/importOAuthModule\("\.\/([^"]+)\.ts"\)/g)) {
		if (!(match[1] in lazyEntryPoints)) {
			throw new Error(`OAuth flow "${match[1]}" is lazily imported but has no lazy bundle entry`);
		}
	}

	const lazyOutDir = dirname(findContainingOutput(mainMetafile, "packages/ai/dist/auth/oauth/load.js"));
	for (const loader of ["packages/coding-agent/dist/utils/image-resize.js", "packages/coding-agent/dist/config.js"]) {
		if (dirname(findContainingOutput(mainMetafile, loader)) !== lazyOutDir) {
			throw new Error(`${loader} and the OAuth loader were emitted into different directories`);
		}
	}

	const lazyResult = await build({
		...commonBuildOptions(),
		entryNames: "[name]",
		entryPoints: lazyEntryPoints,
		outdir: lazyOutDir,
		splitting: false,
	});

	// getCodemodeWorkerSpecifier() in config.ts spawns the codemode worker from an in-memory data: URL.
	const codemodeWorkerResult = await build({
		...commonBuildOptions(),
		banner: undefined,
		entryNames: "[name]",
		entryPoints: { "codemode-worker": codemodeWorkerEntry },
		outdir: lazyOutDir,
		splitting: false,
	});
	for (const [outputPath, output] of Object.entries(codemodeWorkerResult.metafile.outputs)) {
		const invalid = output.imports.filter((imported) => imported.kind !== "import-statement" || !isBuiltin(imported.path));
		if (invalid.length > 0) {
			throw new Error(
				`Codemode worker must only import Node builtins: ${invalid.map((imported) => imported.path).join(", ")}`,
			);
		}
		if (readFileSync(resolve(repoRoot, outputPath), "utf8").includes("import.meta")) {
			throw new Error("Codemode worker must not use import.meta");
		}
	}

	return [lazyResult.metafile, codemodeWorkerResult.metafile];
}
