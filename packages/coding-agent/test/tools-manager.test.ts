import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureTool, getToolPath, setConfiguredToolPaths, type ToolStatus } from "../src/utils/tools-manager.ts";

describe("tools-manager (manual fd/rg configuration, no auto-download)", () => {
	let tempDir: string;
	let originalAgentDir: string | undefined;
	let originalFdPath: string | undefined;
	let originalRgPath: string | undefined;
	let originalPath: string | undefined;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-lite-tools-"));
		originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		originalFdPath = process.env.PI_FD_PATH;
		originalRgPath = process.env.PI_RG_PATH;
		originalPath = process.env.PATH;

		process.env.PI_CODING_AGENT_DIR = tempDir;
		delete process.env.PI_FD_PATH;
		delete process.env.PI_RG_PATH;
		setConfiguredToolPaths(undefined);
	});

	afterEach(() => {
		setConfiguredToolPaths(undefined);
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		if (originalFdPath === undefined) delete process.env.PI_FD_PATH;
		else process.env.PI_FD_PATH = originalFdPath;
		if (originalRgPath === undefined) delete process.env.PI_RG_PATH;
		else process.env.PI_RG_PATH = originalRgPath;
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("prefers PI_FD_PATH / PI_RG_PATH over settings.json and bin dir", async () => {
		const envFd = join(tempDir, "env-fd");
		const settingsFd = join(tempDir, "settings-fd");
		writeFileSync(envFd, "");
		writeFileSync(settingsFd, "");

		setConfiguredToolPaths({ fdPath: settingsFd });
		process.env.PI_FD_PATH = envFd;

		expect(getToolPath("fd")).toBe(envFd);
		expect(await ensureTool("fd")).toBe(envFd);
	});

	it("reads tools.fdPath / tools.rgPath from settings.json", async () => {
		const settingsRg = join(tempDir, "custom-rg");
		writeFileSync(settingsRg, "");
		writeFileSync(join(tempDir, "settings.json"), JSON.stringify({ tools: { rgPath: settingsRg } }));

		expect(getToolPath("rg")).toBe(settingsRg);
		expect(await ensureTool("rg")).toBe(settingsRg);
	});

	it("finds manually placed binaries in <agentDir>/bin/", () => {
		const binDir = join(tempDir, "bin");
		mkdirSync(binDir, { recursive: true });
		const binaryName = process.platform === "win32" ? "fd.exe" : "fd";
		const binFd = join(binDir, binaryName);
		writeFileSync(binFd, "");

		expect(getToolPath("fd")).toBe(binFd);
	});

	it("never downloads when missing and emits a clear manual configuration warning", async () => {
		process.env.PATH = "";
		const statuses: ToolStatus[] = [];
		const result = await ensureTool("rg", (status) => statuses.push(status));

		expect(result).toBeUndefined();
		expect(statuses).toHaveLength(1);
		expect(statuses[0]?.type).toBe("warning");
		expect(statuses[0]?.message).toContain("PI_RG_PATH");
		expect(statuses[0]?.message).toContain("tools.rgPath");
	});

	it("does not fall back to stale settings.json when setConfiguredToolPaths clears a path", async () => {
		const staleFd = join(tempDir, "stale-fd");
		writeFileSync(staleFd, "");
		writeFileSync(join(tempDir, "settings.json"), JSON.stringify({ tools: { fdPath: staleFd } }));
		process.env.PATH = "";

		setConfiguredToolPaths({});

		expect(getToolPath("fd")).toBeNull();
		expect(await ensureTool("fd")).toBeUndefined();
	});
});
