import { spawnSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { platform } from "os";
import { join } from "path";
import { getAgentDir, getBinDir } from "../config.ts";

export interface ConfiguredToolPaths {
	fdPath?: string;
	rgPath?: string;
}

interface ToolConfig {
	name: string;
	binaryName: string;
	envVar: "PI_FD_PATH" | "PI_RG_PATH";
	settingKey: "fdPath" | "rgPath";
	systemBinaryNames?: string[];
}

const TOOLS: Record<"fd" | "rg", ToolConfig> = {
	fd: {
		name: "fd",
		binaryName: "fd",
		envVar: "PI_FD_PATH",
		settingKey: "fdPath",
		systemBinaryNames: ["fd", "fdfind"],
	},
	rg: {
		name: "ripgrep",
		binaryName: "rg",
		envVar: "PI_RG_PATH",
		settingKey: "rgPath",
	},
};

let configuredPaths: ConfiguredToolPaths | undefined;

/** Provide tool paths loaded from SettingsManager. Pass `undefined` to fall back to reading settings.json from disk. */
export function setConfiguredToolPaths(paths: ConfiguredToolPaths | undefined): void {
	configuredPaths = paths ? { ...paths } : undefined;
}

function readConfiguredToolPathFromSettings(settingKey: "fdPath" | "rgPath"): string | undefined {
	if (configuredPaths !== undefined) {
		const fromMemory = configuredPaths[settingKey]?.trim();
		return fromMemory || undefined;
	}
	try {
		const settingsPath = join(getAgentDir(), "settings.json");
		if (!existsSync(settingsPath)) return undefined;
		const parsed: unknown = JSON.parse(readFileSync(settingsPath, "utf-8"));
		if (typeof parsed !== "object" || parsed === null || !("tools" in parsed)) return undefined;
		const tools = (parsed as { tools?: unknown }).tools;
		if (typeof tools !== "object" || tools === null) return undefined;
		const value = (tools as Record<string, unknown>)[settingKey];
		return typeof value === "string" && value.trim() ? value.trim() : undefined;
	} catch {
		return undefined;
	}
}

function commandExists(cmd: string): boolean {
	try {
		const result = spawnSync(cmd, ["--version"], { stdio: "pipe" });
		return result.error === undefined || result.error === null;
	} catch {
		return false;
	}
}

function formatManualConfigHint(config: ToolConfig): string {
	return `${config.name} not found. Auto-download is disabled in pi-lite. Configure manually via ${config.envVar}, settings.json (tools.${config.settingKey}), ${getBinDir()}, or system PATH.`;
}

/**
 * Resolve the path to `fd` or `rg` without downloading binaries.
 * Priority:
 * 1. Environment variable (`PI_FD_PATH` / `PI_RG_PATH`)
 * 2. `settings.json` (`tools.fdPath` / `tools.rgPath`)
 * 3. `<agentDir>/bin/fd(.exe)` or `rg(.exe)`
 * 4. System `PATH`
 */
export function getToolPath(tool: "fd" | "rg"): string | null {
	const config = TOOLS[tool];
	if (!config) return null;

	const envPath = process.env[config.envVar]?.trim();
	if (envPath && existsSync(envPath)) {
		return envPath;
	}

	const settingsPath = readConfiguredToolPathFromSettings(config.settingKey);
	if (settingsPath && existsSync(settingsPath)) {
		return settingsPath;
	}

	const localPath = join(getBinDir(), config.binaryName + (platform() === "win32" ? ".exe" : ""));
	if (existsSync(localPath)) {
		return localPath;
	}

	const systemBinaryNames = config.systemBinaryNames ?? [config.binaryName];
	for (const systemBinaryName of systemBinaryNames) {
		if (commandExists(systemBinaryName)) {
			return systemBinaryName;
		}
	}

	return null;
}

export interface ToolStatus {
	type: "info" | "warning";
	message: string;
}

/**
 * Check whether a tool is configured and available. Never downloads binaries.
 * Reports actionable manual configuration instructions through `onStatus` when missing.
 */
export async function ensureTool(
	tool: "fd" | "rg",
	onStatus?: (status: ToolStatus) => void,
): Promise<string | undefined> {
	const config = TOOLS[tool];
	if (!config) return undefined;

	const envPath = process.env[config.envVar]?.trim();
	if (envPath) {
		if (existsSync(envPath)) return envPath;
		onStatus?.({
			type: "warning",
			message: `${config.envVar} points to a missing file: ${envPath}. ${formatManualConfigHint(config)}`,
		});
		return undefined;
	}

	const settingsPath = readConfiguredToolPathFromSettings(config.settingKey);
	if (settingsPath) {
		if (existsSync(settingsPath)) return settingsPath;
		onStatus?.({
			type: "warning",
			message: `settings.json tools.${config.settingKey} points to a missing file: ${settingsPath}. ${formatManualConfigHint(config)}`,
		});
		return undefined;
	}

	const existingPath = getToolPath(tool);
	if (existingPath) {
		return existingPath;
	}

	onStatus?.({
		type: "warning",
		message: formatManualConfigHint(config),
	});
	return undefined;
}
