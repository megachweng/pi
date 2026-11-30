#!/usr/bin/env node

import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
const tuiOutDir = join(outNodeModules, "@earendil-works", "pi-tui");
mkdirSync(join(tuiOutDir, "dist"), { recursive: true });
writeFileSync(
	join(tuiOutDir, "package.json"),
	`${JSON.stringify({ name: "@earendil-works/pi-tui", version: codingAgentPkg.version, type: "module", main: "./dist/index.js" }, null, "\t")}\n`,
);
writeFileSync(join(tuiOutDir, "dist", "index.js"), "export {};\n");
for (const plat of ["win32", "darwin", "linux"]) {
	const prebuildsSrc = join(tuiDir, "native", plat, "prebuilds");
	if (existsSync(prebuildsSrc)) {
		cpSync(prebuildsSrc, join(tuiOutDir, "native", plat, "prebuilds"), { recursive: true });
	}
}

// 4. Write portable package metadata, docs, and entry launchers.
const portablePkg = {
	name: codingAgentPkg.name,
	version: codingAgentPkg.version,
	description: "pi-lite portable Node.js bundle",
	type: "module",
	bin: {
		pi: "./cli.js",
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
