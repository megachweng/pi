#!/usr/bin/env node

import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildLazyRuntimeFiles, commonBuildOptions, validateExternalImports } from "./coding-agent-bundle-options.mjs";
import { execNpmSync } from "./npm-command.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, "..");
const codingAgentDir = join(repoRoot, "packages", "coding-agent");
const codingAgentDistDir = join(codingAgentDir, "dist");
const tuiDir = join(repoRoot, "packages", "tui");
const outDir = join(repoRoot, "dist", "pi-lite");

const requiredBundleCli = join(codingAgentDistDir, "bundle", "cli.js");
if (!existsSync(requiredBundleCli)) {
	throw new Error(
		`Missing ${relative(repoRoot, requiredBundleCli)}. Run "npm run build" or "npm run build:offline" first.`,
	);
}

const codingAgentPkg = JSON.parse(readFileSync(join(codingAgentDir, "package.json"), "utf8"));

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// 1. Copy bundled CLI, workers, lazy chunks, and static assets.
cpSync(join(codingAgentDistDir, "bundle"), join(outDir, "dist", "bundle"), { recursive: true });
cpSync(
	join(codingAgentDistDir, "modes", "interactive", "theme"),
	join(outDir, "dist", "modes", "interactive", "theme"),
	{ recursive: true },
);
cpSync(
	join(codingAgentDistDir, "modes", "interactive", "assets"),
	join(outDir, "dist", "modes", "interactive", "assets"),
	{ recursive: true },
);
cpSync(join(codingAgentDistDir, "core", "export-html"), join(outDir, "dist", "core", "export-html"), {
	recursive: true,
});

// 2. Copy minimal zero-dependency runtime packages that stay external to the bundle.
const outNodeModules = join(outDir, "node_modules");
mkdirSync(outNodeModules, { recursive: true });

cpSync(join(repoRoot, "node_modules", "jiti"), join(outNodeModules, "jiti"), { recursive: true });
cpSync(
	join(repoRoot, "node_modules", "@silvia-odwyer", "photon-node"),
	join(outNodeModules, "@silvia-odwyer", "photon-node"),
	{ recursive: true },
);

const quickJsSrc = join(repoRoot, "node_modules", "quickjs-wasi");
const quickJsDest = join(outNodeModules, "quickjs-wasi");
mkdirSync(quickJsDest, { recursive: true });
cpSync(join(quickJsSrc, "package.json"), join(quickJsDest, "package.json"));
cpSync(join(quickJsSrc, "quickjs.wasm"), join(quickJsDest, "quickjs.wasm"));
if (existsSync(join(quickJsSrc, "dist"))) {
	cpSync(join(quickJsSrc, "dist"), join(quickJsDest, "dist"), { recursive: true });
}

// 3. Copy pi-tui prebuilt native .node addons (win32, darwin, linux) so native terminal/clipboard support works.
// Step 4 writes the package's manifest and code.
const tuiOutDir = join(outNodeModules, "@earendil-works", "pi-tui");
for (const plat of ["win32", "darwin", "linux"]) {
	const prebuildsSrc = join(tuiDir, "native", plat, "prebuilds");
	if (existsSync(prebuildsSrc)) {
		cpSync(prebuildsSrc, join(tuiOutDir, "native", plat, "prebuilds"), { recursive: true });
	}
}

const SDK_NAMESPACE = "pi-lite-sdk";

/** Output path (without .js) and the module it re-exports; `hasDefault` also re-exports the default export. */
const SDK_ENTRIES = [
	{ out: "dist/sdk/pi-coding-agent", from: "../index.js" },
	{ out: "node_modules/@earendil-works/pi-agent-core/index", from: "@earendil-works/pi-agent-core" },
	{ out: "node_modules/@earendil-works/pi-tui/dist/index", from: "@earendil-works/pi-tui" },
	{ out: "node_modules/@earendil-works/pi-ai/compat", from: "./extensions/pi-ai-extension-view.js" },
	{ out: "node_modules/@earendil-works/pi-ai/oauth", from: "@earendil-works/pi-ai/oauth" },
	{ out: "node_modules/@earendil-works/pi-ai/providers/all", from: "@earendil-works/pi-ai/providers/all" },
	{ out: "node_modules/typebox/index", from: "typebox", hasDefault: true },
	{ out: "node_modules/typebox/compile", from: "typebox/compile", hasDefault: true },
	{ out: "node_modules/typebox/value", from: "typebox/value", hasDefault: true },
];

// Entries are generated re-export modules, resolved from coding-agent's dist/core so its dependencies apply.
const sdkEntryPlugin = {
	name: "pi-lite-sdk-entries",
	setup(pluginBuild) {
		pluginBuild.onResolve({ filter: new RegExp(`^${SDK_NAMESPACE}:`) }, (args) => ({
			namespace: SDK_NAMESPACE,
			path: args.path.slice(SDK_NAMESPACE.length + 1),
		}));
		pluginBuild.onLoad({ filter: /.*/, namespace: SDK_NAMESPACE }, (args) => {
			const entry = SDK_ENTRIES.find((candidate) => candidate.out === args.path);
			const from = JSON.stringify(entry.from);
			return {
				contents: `export * from ${from};\n${entry.hasDefault ? `export { default } from ${from};\n` : ""}`,
				loader: "js",
				resolveDir: join(codingAgentDistDir, "core"),
			};
		});
	},
};

/** Build the SDK entries into the portable tree and write the package manifests that expose them. */
async function buildPortableSdk() {
	const entries = Object.fromEntries(SDK_ENTRIES.map((entry) => [entry.out, `${SDK_NAMESPACE}:${entry.out}`]));
	const result = await build({
		...commonBuildOptions(),
		entryNames: "[dir]/[name]",
		entryPoints: entries,
		outdir: outDir,
		chunkNames: "dist/sdk/chunks/[name]-[hash]",
		splitting: true,
		plugins: [...commonBuildOptions().plugins, sdkEntryPlugin],
	});
	// The SDK chunks hold the same computed-URL loaders as the CLI bundle. Without these files a
	// subagent child fails GitHub Copilot sign-in with "Cannot find module .../chunks/github-copilot".
	validateExternalImports([result.metafile, ...(await buildLazyRuntimeFiles(result.metafile))]);

	const version = (pkgDir) => JSON.parse(readFileSync(join(repoRoot, "packages", pkgDir, "package.json"), "utf8")).version;
	const typeboxVersion = JSON.parse(readFileSync(join(repoRoot, "node_modules", "typebox", "package.json"), "utf8")).version;
	writeManifest(join(outNodeModules, "@earendil-works", "pi-agent-core"), {
		name: "@earendil-works/pi-agent-core",
		version: version("agent"),
		exports: { ".": "./index.js" },
	});
	// pi-ai's root resolves to the extension view, as in pi's extension loader. No pi-schema dependency is
	// declared: the schema is bundled into these files.
	writeManifest(join(outNodeModules, "@earendil-works", "pi-ai"), {
		name: "@earendil-works/pi-ai",
		version: version("ai"),
		exports: {
			".": "./compat.js",
			"./compat": "./compat.js",
			"./oauth": "./oauth.js",
			"./providers/all": "./providers/all.js",
		},
	});
	writeManifest(join(outNodeModules, "@earendil-works", "pi-tui"), {
		name: "@earendil-works/pi-tui",
		version: version("tui"),
		main: "./dist/index.js",
	});
	writeManifest(join(outNodeModules, "typebox"), {
		name: "typebox",
		version: typeboxVersion,
		exports: { ".": "./index.js", "./compile": "./compile.js", "./value": "./value.js" },
	});
}

function writeManifest(packageDir, manifest) {
	mkdirSync(packageDir, { recursive: true });
	writeFileSync(join(packageDir, "package.json"), `${JSON.stringify({ ...manifest, type: "module" }, null, "\t")}\n`);
}

// 4. Provide pi's SDK as installed npm packages for extensions that run pi out of process.
// Problem: pi-subagents starts background children as a plain `node runner.js`, which imports
// @earendil-works/pi-coding-agent, pi-ai, pi-agent-core, pi-tui and typebox by package name. The bundle
// above has them only inside cli-runtime.js, so the child refused to start ("does not provide ...").
// One esbuild build with code splitting emits every entry, so all of them share one copy of each
// module (one provider registry, one TypeBox), as pi's own extension loader does.
await buildPortableSdk();

// 5. Install the extension packages shipped with the bundle, exactly as pinned in the lockfile.
// pi resolves them at startup like user-installed packages (see getBundledPackagesDir()).
// --legacy-peer-deps matches `pi install`: pi provides the @earendil-works/pi-* peers itself.
const bundledPackagesSrc = join(scriptDir, "portable-packages");
const bundledPackagesDir = join(outDir, "bundled-packages");
mkdirSync(bundledPackagesDir, { recursive: true });
cpSync(join(bundledPackagesSrc, "package.json"), join(bundledPackagesDir, "package.json"));
cpSync(join(bundledPackagesSrc, "package-lock.json"), join(bundledPackagesDir, "package-lock.json"));
execNpmSync(["ci", "--ignore-scripts", "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"], {
	cwd: bundledPackagesDir,
	stdio: "inherit",
});

// 6. Write portable package metadata, docs, and entry launchers.
const portablePkg = {
	name: codingAgentPkg.name,
	version: codingAgentPkg.version,
	description: "pi-lite portable Node.js bundle",
	type: "module",
	bin: {
		pi: "./cli.js",
	},
	exports: {
		".": "./dist/sdk/pi-coding-agent.js",
		"./package.json": "./package.json",
	},
	piConfig: codingAgentPkg.piConfig ?? { configDir: ".pi" },
	engines: codingAgentPkg.engines,
};
writeFileSync(join(outDir, "package.json"), `${JSON.stringify(portablePkg, null, "\t")}\n`);

if (existsSync(join(repoRoot, "PI-LITE.md"))) {
	cpSync(join(repoRoot, "PI-LITE.md"), join(outDir, "README.md"));
}
if (existsSync(join(codingAgentDir, "CHANGELOG.md"))) {
	cpSync(join(codingAgentDir, "CHANGELOG.md"), join(outDir, "CHANGELOG.md"));
}

const cliEntry = `#!/usr/bin/env node
import "./dist/bundle/cli.js";
`;
writeFileSync(join(outDir, "cli.js"), cliEntry);
chmodSync(join(outDir, "cli.js"), 0o755);

const winLauncher = '@echo off\r\nnode "%~dp0cli.js" %*\r\n';
writeFileSync(join(outDir, "pi.cmd"), winLauncher);

function measureDir(dir) {
	let files = 0;
	let bytes = 0;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			const sub = measureDir(full);
			files += sub.files;
			bytes += sub.bytes;
		} else {
			files += 1;
			bytes += statSync(full).size;
		}
	}
	return { files, bytes };
}

const stats = measureDir(outDir);
console.log(
	`Built portable bundle at ${relative(repoRoot, outDir)} (${stats.files} files, ${(stats.bytes / (1024 * 1024)).toFixed(1)} MiB)`,
);
