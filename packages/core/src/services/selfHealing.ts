import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execFile } from "child_process";
import { constants } from "../utils/common/constants";
import { commands } from "../utils/common/commandBuilder";
import { isCopilotInstalled, isClaudeInstalled, isCodexInstalled } from "../utils/aiAssistantUtil";
import { Logs } from "../models/logs";
import { DOC_LINKS } from "../constants/documentation";
import {
	getIdeOnboardingConfigKeys,
	isSelfHealingEnabled,
	BOM_PATTERN,
	isIdeOnboardingAuthenticated,
	setIdeOnboardingAuthenticated,
	syncIdeOnboardingProperties,
} from "./ideOnboardingProperties";

/**
 * Checkmarx Self-Healing: keeps ~/.checkmarx/cx-onboarding-ide.properties in sync with the
 * settings and nudges the user to install GitHub Copilot, Claude Code or Codex / the cx-devassist plugin.
 * For GitHub Copilot the plugin counts as installed when the Copilot CLI or VS Code (Agent Customizations >
 * Plugins) installed it; for Claude Code, when ~/.claude/plugins lists it (the terminal and the VS Code
 * extension share that folder); for Codex, when ~/.codex/config.toml enables it (the terminal, the VS Code
 * extension and the other Codex hosts share that folder).
 */

/** "installAssistant": no assistant extension at all. "installPlugin": an assistant is installed but the plugin is missing for the one that counts. */
export type SelfHealingPrompt = "installAssistant" | "installPlugin" | undefined;

/** The AI assistants whose cx-devassist plugin Self-Healing drives in VS Code. */
export type SelfHealingAssistant = "copilot" | "claude" | "codex";

/** What the install command can be asked to install for: one assistant, or every installed one. */
export type SelfHealingInstallTarget = SelfHealingAssistant | "all";

export const selfHealingAssistantNames: Record<SelfHealingAssistant, string> = {
	copilot: "GitHub Copilot",
	claude: "Claude Code",
	codex: "Codex",
};

export interface SelfHealingPromptState {
	selfHealingEnabled: boolean;
	copilotInstalled: boolean;
	/** Optional so callers written for Copilot only keep working; undefined means not installed. */
	claudeInstalled?: boolean;
	/** Optional for the same reason; undefined means not installed. */
	codexInstalled?: boolean;
	pluginInstalled: boolean;
	shownThisSession: boolean;
}

/** Whether the assistant's own VS Code extension is installed. */
export function isSelfHealingAssistantInstalled(assistant: SelfHealingAssistant): boolean {
	if (assistant === "codex") {
		return isCodexInstalled();
	}
	return assistant === "claude" ? isClaudeInstalled() : isCopilotInstalled();
}

const allSelfHealingAssistants: SelfHealingAssistant[] = ["copilot", "claude", "codex"];

/** The supported assistants whose extension is installed, Copilot first. */
export function getInstalledSelfHealingAssistants(): SelfHealingAssistant[] {
	return allSelfHealingAssistants.filter(isSelfHealingAssistantInstalled);
}

/** "copilot" | "claude" | "codex" | "all" from a command argument, an "AI Assistant" value or a command-link array; else undefined. */
export function parseSelfHealingInstallTarget(value: unknown): SelfHealingInstallTarget | undefined {
	if (Array.isArray(value)) {
		return parseSelfHealingInstallTarget(value[0]);
	}
	const text = typeof value === "string" ? value.trim().toLowerCase() : "";
	return text === "copilot" || text === "claude" || text === "codex" || text === "all" ? text : undefined;
}

/**
 * The assistant named by the "AI Assistant" dropdown (Checkmarx One and Developer Assist each have their own),
 * when Self-Healing supports it (Copilot, Claude or Codex).
 */
export function getPreferredSelfHealingAssistant(): SelfHealingAssistant | undefined {
	return getSelfHealingAssistantChoice().assistant;
}

/**
 * What the "AI Assistant" dropdown says about Self-Healing: `assistant` when it names Copilot, Claude or Codex, and
 * `unsupported` when it names something else, which has no Self-Healing plugin. Never throws.
 */
export function getSelfHealingAssistantChoice(): { assistant?: SelfHealingAssistant; unsupported: boolean } {
	try {
		const value = vscode.workspace.getConfiguration(constants.getAiAssistantConfigSection()).get<string>(constants.aiAssistantConfigKey);
		const target = parseSelfHealingInstallTarget(value);
		if (target === "copilot" || target === "claude" || target === "codex") {
			return { assistant: target, unsupported: false };
		}
		// "all" is an install target, not an assistant: it names no choice, so it is not "unsupported" either.
		return { unsupported: typeof value === "string" && value.trim() !== "" && target !== "all" };
	} catch {
		return { unsupported: false };
	}
}

export const selfHealingMessages = {
	installAssistant: "Checkmarx Self-Healing works with GitHub Copilot, Claude Code and Codex. Install one of them, then turn Self-Healing on again.",
	vsCodeOnly: "Checkmarx Self-Healing works with GitHub Copilot, Claude Code and Codex in Visual Studio Code only.",
	installCopilotButton: "Install Copilot",
	installClaudeButton: "Install Claude Code",
	installCodexButton: "Install Codex",
	installPluginButton: "Install plugin",
	pluginAlreadyInstalled: "The Checkmarx Dev Assist Plugin is already installed.",
	installingPlugin: "Installing the Checkmarx Dev Assist Plugin...",
	pluginInstalled: "The Checkmarx Dev Assist Plugin is installed. Start a new Copilot Chat to use it.",
	pluginInstalledCodex:
		"The Checkmarx Dev Assist Plugin is installed. Start a new Codex chat, then go to Codex Settings -> Hooks and trust the Checkmarx Dev Assist hooks so Self-Healing can run.",
	pluginInstalledClaude: "The Checkmarx Dev Assist Plugin is installed. Start a new Claude Code chat or run /reload-plugins to use it.",
	pluginInstallFailed: "Could not install the Checkmarx Dev Assist Plugin.",
	pluginInstalledDetected: "Checkmarx Dev Assist Plugin installed.",
	selfHealingActive: "Self-Healing is active for code generated by GitHub Copilot, Claude Code and Codex in VS Code.",
	selfHealingOff: "Turn on Self-Healing to automatically fix code generated by GitHub Copilot, Claude Code and Codex in VS Code.",
	codexTrustHint: "For Codex, trust the Checkmarx Dev Assist hooks in Codex Settings -> Hooks.",
	enableSelfHealingButton: "Enable Self-Healing",
	unsupportedEditor: "Checkmarx Self-Healing is not supported in this editor. It works with GitHub Copilot Chat, Claude Code and Codex in Visual Studio Code only.",
	pluginReady: "You’re all set for automatic scanning and remediation of vulnerabilities using Checkmarx Dev Assist Plugin.",
	pluginNeeded: "Install the Checkmarx Dev Assist Plugin to turn on automatic scanning and remediation of vulnerabilities for GitHub Copilot, Claude Code and Codex in VS Code.",
	installationGuideButton: "Installation guide",
	signInRequired: "Sign in to turn on Checkmarx Dev Assist Plugin Self-Healing.",
	copilotCliMissing: "GitHub Copilot CLI is not available. Install the Checkmarx Dev Assist Plugin using the GitHub Copilot CLI. Please refer to the installation documentation.",
	showLogsButton: "Show logs",
	selfHealingSignInToEnable: "Sign in to Checkmarx to turn on Self-Healing.",
	selfHealingTurnedOffOnLogout: "Self-Healing was turned off because you signed out. Sign in to turn it back on.",
	codexCliMissing: "Codex CLI is not available. Install the Checkmarx Dev Assist Plugin through Codex. Please refer to the installation documentation.",
	claudeCliMissing: "Claude Code CLI is not available. Install the Checkmarx Dev Assist Plugin through Claude Code. Please refer to the installation documentation.",
	installFailedGuide: "Could not install the Checkmarx Dev Assist Plugin. Please refer to the installation documentation.",
	installFailedGuideCodex: "Could not install the Checkmarx Dev Assist Plugin for Codex. Please refer to the installation documentation.",
	installFailedGuideClaude: "Could not install the Checkmarx Dev Assist Plugin for Claude Code. Please refer to the installation documentation.",
	unsupportedAssistant: "Checkmarx Self-Healing supports only GitHub Copilot, Claude Code and Codex. Switch the AI Assistant to Copilot, Claude or Codex to enable Self-Healing.",
};

export const selfHealingInstallMessages = {
	installButton: "Install",
	inProgress: "The Checkmarx Dev Assist Plugin is already being installed.",
};

/** Modal title: names the assistant(s) the plugin is about to be installed for. */
export function installConfirmationTitle(assistants: SelfHealingAssistant[]): string {
	return `Install the Checkmarx Dev Assist Plugin for ${joinNames(assistants)}?`;
}

/** Modal body: what is installed, for which assistant, and the exact commands that run. */
export function installConfirmationDetail(assistants: SelfHealingAssistant[]): string {
	const lines = assistants.map(assistant => {
		const commands = installCommandsFor(assistant).map(command => `  ${command}`).join("\n");
		const trust =
			assistant === "codex" ? "\nAfterwards, trust the Checkmarx Dev Assist hooks in Codex Settings -> Hooks, or Self-Healing will not run." : "";
		return `${selfHealingAssistantNames[assistant]} runs:\n${commands}${trust}`;
	});
	return (
		`${joinNames(assistants)} ${assistants.length > 1 ? "are" : "is"} selected as your AI Assistant. This installs the ${constants.cxDevAssistPluginName} plugin ` +
		`from the Checkmarx marketplace so Checkmarx can scan and self-heal the code it generates in VS Code.\n\n${lines.join("\n\n")}`
	);
}

/** "GitHub Copilot", "GitHub Copilot and Claude Code", "GitHub Copilot, Claude Code and Codex". */
export function joinNames(assistants: SelfHealingAssistant[]): string {
	const names = assistants.map(assistant => selfHealingAssistantNames[assistant]);
	return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The CLI commands the install runs for one assistant, as shown to the user. */
export function installCommandsFor(assistant: SelfHealingAssistant): string[] {
	const cli = assistant === "codex" ? "codex" : assistant === "claude" ? "claude" : "copilot";
	return (cliInstallArgsFor(assistant) as string[][]).map(args => `${cli} ${args.join(" ")}`);
}

/** Checkbox turned off because the user declined the install. */
export function turnedOffWithoutPluginMessage(assistants: SelfHealingAssistant[]): string {
	return `Self-Healing was turned off because the Checkmarx Dev Assist Plugin is not installed for ${joinNames(assistants)}.`;
}

/** The plugin is installed for the selected assistant but Self-Healing is off. */
export function pluginInstalledTurnOnMessage(assistants: SelfHealingAssistant[]): string {
	return `The Checkmarx Dev Assist Plugin is installed for ${joinNames(assistants)}. Turn on Self-Healing?`;
}

/** The missing-plugin message naming the assistants that still need it ("GitHub Copilot and Claude Code"). */
export function pluginNeededFor(assistants: SelfHealingAssistant[]): string {
	const names = assistants.map(assistant => selfHealingAssistantNames[assistant]).join(" and ");
	return `Install the Checkmarx Dev Assist Plugin to turn on automatic scanning and remediation of vulnerabilities for ${names} in VS Code.`;
}

/** "Claude Code is not installed..." for an install requested for an assistant that is missing. */
export function assistantNotInstalledMessage(assistant: SelfHealingAssistant): string {
	return `${selfHealingAssistantNames[assistant]} is not installed. Install it to use Checkmarx Self-Healing with it.`;
}

/** The VS Code extension that provides the assistant. */
export function getSelfHealingAssistantExtensionId(assistant: SelfHealingAssistant): string {
	if (assistant === "claude") {
		return constants.claudeChatExtensionId;
	}
	return assistant === "codex" ? constants.codexChatExtensionId : constants.copilotChatExtensionId;
}

function installAssistantButton(assistant: SelfHealingAssistant): string {
	if (assistant === "claude") {
		return selfHealingMessages.installClaudeButton;
	}
	return assistant === "codex" ? selfHealingMessages.installCodexButton : selfHealingMessages.installCopilotButton;
}

let shownThisSession = false;
// Set by a login or by turning Self-Healing ON; the Copilot config watcher only re-evaluates after that
let promptArmed = false;
let currentLogs: Logs | undefined;
let selfHealingContext: vscode.ExtensionContext | undefined;
// Last known plugin detection; a change from false to true shows the "installed" confirmation once
let pluginDetected: boolean | undefined;
let installedConfirmationShown = false;

/** Pure gating logic for the install messages. */
export function decideSelfHealingPrompt(state: SelfHealingPromptState): SelfHealingPrompt {
	if (!state.selfHealingEnabled || state.shownThisSession) {
		return undefined;
	}
	if (!state.copilotInstalled && !state.claudeInstalled && !state.codexInstalled) {
		return "installAssistant";
	}
	if (!state.pluginInstalled) {
		return "installPlugin";
	}
	return undefined;
}

export function getCopilotConfigPath(homeDir: string = os.homedir()): string {
	return path.join(homeDir, ".copilot", "config.json");
}

/** Removes // and /* *\/ comments and trailing commas, leaving string literals untouched. */
export function stripJsonComments(text: string): string {
	let out = "";
	let inString = false;
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		const next = text[i + 1];
		if (inString) {
			out += ch;
			if (ch === "\\" && i + 1 < text.length) {
				out += next;
				i += 2;
				continue;
			}
			if (ch === "\"") {
				inString = false;
			}
			i++;
		} else if (ch === "\"") {
			inString = true;
			out += ch;
			i++;
		} else if (ch === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") {
				i++;
			}
		} else if (ch === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
				i++;
			}
			i += 2;
		} else {
			out += ch;
			i++;
		}
	}
	return removeTrailingCommas(out);
}

/** Removes commas directly followed (after whitespace) by } or ], outside string literals. */
function removeTrailingCommas(text: string): string {
	let out = "";
	let inString = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			out += ch;
			if (ch === "\\" && i + 1 < text.length) {
				out += text[++i];
			} else if (ch === "\"") {
				inString = false;
			}
			continue;
		}
		if (ch === "\"") {
			inString = true;
		} else if (ch === ",") {
			let j = i + 1;
			while (j < text.length && /\s/.test(text[j])) {
				j++;
			}
			if (text[j] === "}" || text[j] === "]") {
				continue;
			}
		}
		out += ch;
	}
	return out;
}

/** Where the Copilot CLI keeps cx-devassist: ~/.copilot/installed-plugins/cx-devassist-marketplace/cx-devassist. */
export function getCopilotCliPluginDir(homeDir: string = os.homedir()): string {
	return path.join(homeDir, ".copilot", "installed-plugins", constants.cxDevAssistPluginMarketplace, constants.cxDevAssistPluginName);
}

/** The folder of the enabled cx-devassist entry in ~/.copilot/config.json, or undefined when there is none. */
export function getCopilotCliInstallPath(homeDir?: string): string | undefined {
	try {
		const raw = fs.readFileSync(getCopilotConfigPath(homeDir), "utf8").replace(BOM_PATTERN, "");
		const config = JSON.parse(stripJsonComments(raw));
		const plugins = config?.installedPlugins;
		if (!Array.isArray(plugins)) {
			return undefined;
		}
		const entry = plugins.find(
			(p: { name?: unknown; marketplace?: unknown; enabled?: unknown }) =>
				p?.name === constants.cxDevAssistPluginName &&
				p?.marketplace === constants.cxDevAssistPluginMarketplace &&
				p?.enabled !== false
		);
		if (!entry) {
			return undefined;
		}
		return typeof entry.cache_path === "string" && entry.cache_path ? entry.cache_path : getCopilotCliPluginDir(homeDir);
	} catch {
		return undefined;
	}
}

/** True when ~/.copilot/config.json lists an enabled cx-devassist plugin from cx-devassist-marketplace. */
export function isCxDevAssistPluginInstalled(homeDir?: string): boolean {
	return getCopilotCliInstallPath(homeDir) !== undefined;
}

/** ~/.claude/plugins: where Claude Code keeps plugins, for the terminal and for its VS Code extension alike. */
export function getClaudePluginsDir(homeDir: string = os.homedir()): string {
	return path.join(homeDir, ".claude", "plugins");
}

/** ~/.claude/plugins/installed_plugins.json: { version, plugins: { "<name>@<marketplace>": [{ scope, installPath, ... }] } }. */
export function getClaudeInstalledPluginsPath(homeDir?: string): string {
	return path.join(getClaudePluginsDir(homeDir), "installed_plugins.json");
}

/** ~/.claude/settings.json: its "enabledPlugins" map holds the plugins the user switched off. */
export function getClaudeSettingsPath(homeDir: string = os.homedir()): string {
	return path.join(homeDir, ".claude", "settings.json");
}

function isCxDevAssistClaudePluginKey(key: string): boolean {
	return key.toLowerCase().startsWith(`${constants.cxDevAssistPluginName}@`);
}

/** Keys of ~/.claude/settings.json "enabledPlugins" set to false. Never throws. */
function getClaudeDisabledPlugins(homeDir?: string): Set<string> {
	const disabled = new Set<string>();
	try {
		const json = readJsonLenient(getClaudeSettingsPath(homeDir));
		const enabled = json && json.kind === "json" ? (json.value as { enabledPlugins?: unknown })?.enabledPlugins : undefined;
		if (enabled && typeof enabled === "object" && !Array.isArray(enabled)) {
			for (const [key, value] of Object.entries(enabled as Record<string, unknown>)) {
				if (value === false) {
					disabled.add(key);
				}
			}
		}
	} catch {
		// nothing is known to be disabled
	}
	return disabled;
}

/**
 * The folder of the cx-devassist entry (any marketplace) in ~/.claude/plugins/installed_plugins.json whose
 * installPath exists and that is not switched off in ~/.claude/settings.json; undefined when there is none.
 * Claude Code runs the same install in the terminal and in its VS Code extension. Never throws.
 */
export function getClaudeCodePluginInstallPath(homeDir?: string): string | undefined {
	try {
		const json = readJsonLenient(getClaudeInstalledPluginsPath(homeDir));
		if (!json || json.kind !== "json") {
			return undefined;
		}
		const plugins = (json.value as { plugins?: unknown })?.plugins;
		if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) {
			return undefined;
		}
		const disabled = getClaudeDisabledPlugins(homeDir);
		for (const [key, entries] of Object.entries(plugins as Record<string, unknown>)) {
			if (!isCxDevAssistClaudePluginKey(key) || disabled.has(key)) {
				continue;
			}
			for (const entry of Array.isArray(entries) ? entries : [entries]) {
				const installPath = (entry as { installPath?: unknown } | undefined)?.installPath;
				if (typeof installPath === "string" && installPath !== "" && fs.existsSync(installPath)) {
					return installPath;
				}
			}
		}
	} catch {
		// not installed, for messaging only
	}
	return undefined;
}

/** True when Claude Code has an enabled cx-devassist plugin installed. */
export function isCxDevAssistClaudePluginInstalled(homeDir?: string): boolean {
	return getClaudeCodePluginInstallPath(homeDir) !== undefined;
}

/** ~/.vscode/agent-plugins/installed.json: plugins installed by VS Code (default profile). */
export function getVsCodeInstalledPluginsPath(homeDir: string = os.homedir()): string {
	return path.join(homeDir, ".vscode", "agent-plugins", "installed.json");
}

/** <VS Code user-data>/agentPlugins/cache.json: plugins VS Code runs. */
export function getVsCodeAgentPluginsCachePath(userDataDir: string): string {
	return path.join(userDataDir, "agentPlugins", "cache.json");
}

/**
 * VS Code user-data dir from context.globalStorageUri, which is <user-data>/User/globalStorage/<ext-id>
 * or <user-data>/User/profiles/<id>/globalStorage/<ext-id>: the parent of the nearest "User" folder.
 */
export function getVsCodeUserDataDir(context?: Pick<vscode.ExtensionContext, "globalStorageUri">): string | undefined {
	try {
		const storagePath = context?.globalStorageUri?.fsPath;
		if (!storagePath) {
			return undefined;
		}
		let current = path.resolve(storagePath);
		for (; ;) {
			const parent = path.dirname(current);
			if (parent === current) {
				return undefined;
			}
			if (path.basename(current).toLowerCase() === "user") {
				return parent;
			}
			current = parent;
		}
	} catch {
		return undefined;
	}
}

type LenientJson = { kind: "json"; value: unknown } | { kind: "text"; text: string };

/** Reads a (comment-tolerant) JSON file; undefined when missing or unreadable. */
function readJsonLenient(filePath: string): LenientJson | undefined {
	let text: string;
	try {
		text = fs.readFileSync(filePath, "utf8").replace(BOM_PATTERN, "");
	} catch {
		return undefined;
	}
	try {
		return { kind: "json", value: JSON.parse(stripJsonComments(text)) };
	} catch {
		return { kind: "text", text };
	}
}

function containsArray(value: unknown): boolean {
	if (Array.isArray(value)) {
		return true;
	}
	return !!value && typeof value === "object" && Object.values(value as object).some(containsArray);
}

/**
 * Candidates that may describe one plugin: every string (values and keys), every array element,
 * and every object property whose value holds no array (so a list of entries is never merged into one).
 */
function collectPluginCandidates(node: unknown, out: string[]): void {
	if (typeof node === "string") {
		out.push(node);
	} else if (Array.isArray(node)) {
		for (const item of node) {
			if (item && typeof item === "object" && !Array.isArray(item)) {
				out.push(JSON.stringify(item));
			}
			collectPluginCandidates(item, out);
		}
	} else if (node && typeof node === "object") {
		for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
			out.push(key);
			if (value && typeof value === "object" && !containsArray(value)) {
				out.push(JSON.stringify({ [key]: value }));
			}
			collectPluginCandidates(value, out);
		}
	}
}

function normalizeForMatch(text: string): string {
	let decoded = text;
	try {
		decoded = decodeURIComponent(text);
	} catch {
		// keep as is
	}
	return decoded.replace(/\\\\/g, "/").replace(/\\/g, "/").toLowerCase();
}

/** cx-devassist (or copilot-devassist) together with cx-agentic-ai, case-insensitive. */
export function refersToCxDevAssistFromAgenticAi(text: string): boolean {
	const t = normalizeForMatch(text);
	return t.includes("cx-agentic-ai") && (t.includes("cx-devassist") || t.includes("copilot-devassist"));
}


/**
 * installed.json files of VS Code's own plugin installs: VS Code keeps one per profile, in the profile's
 * agent-plugins home next to mcp.json — <user-data>/User/agent-plugins/installed.json (default profile)
 * and <user-data>/User/profiles/<id>/agent-plugins/installed.json.
 */
export function getVsCodeProfileInstalledPluginsPaths(userDataDir: string): string[] {
	const userDir = path.join(userDataDir, "User");
	const paths = [path.join(userDir, "agent-plugins", "installed.json")];
	try {
		for (const profile of fs.readdirSync(path.join(userDir, "profiles"))) {
			paths.push(path.join(userDir, "profiles", profile, "agent-plugins", "installed.json"));
		}
	} catch {
		// no named profiles
	}
	return paths;
}

/** The installed.json files (profile homes, or ~/.vscode/agent-plugins) that list cx-devassist from Checkmarx/cx-agentic-ai. */
export function getCxDevAssistVsCodeInstalledJsonFiles(homeDir?: string, userDataDir?: string): string[] {
	const files = [getVsCodeInstalledPluginsPath(homeDir), ...(userDataDir ? getVsCodeProfileInstalledPluginsPaths(userDataDir) : [])];
	return files.filter(isCxDevAssistInInstalledJsonFile);
}

/** (a) An installed.json (profile homes, or ~/.vscode/agent-plugins) refers to cx-devassist from Checkmarx/cx-agentic-ai. */
export function isCxDevAssistInVsCodeInstalledJson(homeDir?: string, userDataDir?: string): boolean {
	return getCxDevAssistVsCodeInstalledJsonFiles(homeDir, userDataDir).length > 0;
}

function isCxDevAssistInInstalledJsonFile(file: string): boolean {
	try {
		const json = readJsonLenient(file);
		if (!json) {
			return false;
		}
		if (json.kind === "text") {
			return refersToCxDevAssistFromAgenticAi(json.text);
		}
		const candidates: string[] = [];
		collectPluginCandidates(json.value, candidates);
		return candidates.some(refersToCxDevAssistFromAgenticAi);
	} catch {
		return false;
	}
}

export interface PluginDetectionOptions {
	homeDir?: string;
	userDataDir?: string;
}

/** ~/.codex: where Codex keeps its config and plugins, for the terminal, the VS Code extension and the other hosts alike. */
export function getCodexHomeDir(homeDir: string = os.homedir()): string {
	const fromEnv = process.env.CODEX_HOME;
	return homeDir === os.homedir() && fromEnv && fromEnv.trim() ? fromEnv : path.join(homeDir, ".codex");
}

/** ~/.codex/config.toml: [plugins."<name>@<marketplace>"] tables with `enabled = true|false`. */
export function getCodexConfigPath(homeDir?: string): string {
	return path.join(getCodexHomeDir(homeDir), "config.toml");
}

/** ~/.codex/plugins/cache/<marketplace>/<plugin>: the installed copy of a plugin. */
export function getCodexPluginsCacheDir(homeDir?: string): string {
	return path.join(getCodexHomeDir(homeDir), "plugins", "cache");
}

/** The `[plugins."cx-devassist@..."]` table names in a config.toml text, with their `enabled` value (default true). */
export function parseCodexCxDevAssistPlugins(toml: string): Array<{ key: string; enabled: boolean }> {
	const found: Array<{ key: string; enabled: boolean }> = [];
	let current: { key: string; enabled: boolean } | undefined;
	for (const rawLine of toml.replace(/^\uFEFF/, "").split(/\r?\n/)) {
		const line = rawLine.trim();
		const header = /^\[\s*plugins\s*\.\s*(?:"([^"]+)"|'([^']+)')\s*\]$/.exec(line);
		if (header) {
			const key = header[1] ?? header[2];
			current = key.toLowerCase().startsWith(`${constants.cxDevAssistPluginName}@`) ? { key, enabled: true } : undefined;
			if (current) {
				found.push(current);
			}
			continue;
		}
		if (line.startsWith("[")) {
			current = undefined;
			continue;
		}
		if (current && /^enabled\s*=\s*false\b/.test(line)) {
			current.enabled = false;
		}
	}
	return found;
}

/**
 * The cached folder of an enabled cx-devassist plugin (any marketplace) in ~/.codex/config.toml, or undefined.
 * Codex runs the same install in the terminal and in its VS Code extension. Never throws.
 */
export function getCodexPluginInstallPath(homeDir?: string): string | undefined {
	try {
		const toml = fs.readFileSync(getCodexConfigPath(homeDir), "utf8");
		for (const plugin of parseCodexCxDevAssistPlugins(toml)) {
			if (!plugin.enabled) {
				continue;
			}
			const [name, marketplace] = plugin.key.split("@");
			const folder = path.join(getCodexPluginsCacheDir(homeDir), marketplace, name);
			if (fs.existsSync(folder)) {
				return folder;
			}
		}
	} catch {
		// no config, or unreadable: not installed
	}
	return undefined;
}

export type CxDevAssistInstallSource = "copilotCli" | "vscode" | "claudeCode" | "codex";

export interface CxDevAssistInstallLocation {
	source: CxDevAssistInstallSource;
	/** The Copilot CLI executable that reported the plugin, the installed.json that records a VS Code install, Claude Code's plugin folder, or Codex's plugin cache folder. */
	path: string;
}

/**
 * The Copilot CLI's own answer: `copilot plugin list --json` lists cx-devassist when the CLI installed it.
 * Returns the CLI executable when it does, undefined when the CLI is missing, fails or lists no enabled
 * cx-devassist. Never throws.
 */
export async function getCopilotCliPluginLocation(): Promise<string | undefined> {
	try {
		const exe = await copilotCliDeps.find();
		if (!exe) {
			return undefined;
		}
		const result = await copilotCliDeps.run(exe, ["plugin", "list", "--json"]);
		if (!result.ok) {
			return undefined;
		}
		const parsed: unknown = JSON.parse(stripJsonComments(result.output));
		const plugins: unknown = Array.isArray(parsed) ? parsed : (parsed as { plugins?: unknown })?.plugins;
		if (!Array.isArray(plugins)) {
			return undefined;
		}
		const installed = plugins.some(
			(p: { name?: unknown; marketplace?: unknown; enabled?: unknown }) =>
				p?.name === constants.cxDevAssistPluginName &&
				(p?.marketplace === undefined || p?.marketplace === constants.cxDevAssistPluginMarketplace) &&
				p?.enabled !== false
		);
		return installed ? exe : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Every place cx-devassist is installed: the Copilot CLI (`copilot plugin list --json`), VS Code's own
 * installs (installed.json, per profile), Claude Code (~/.claude/plugins) and Codex (~/.codex). With `assistant`,
 * only that assistant's installs ("copilot": the Copilot CLI and VS Code; "claude": Claude Code; "codex": Codex). Never throws.
 */
export async function getCxDevAssistInstallLocations(
	options: PluginDetectionOptions = {},
	assistant?: SelfHealingAssistant
): Promise<CxDevAssistInstallLocation[]> {
	const locations: CxDevAssistInstallLocation[] = [];
	if (assistant === undefined || assistant === "copilot") {
		const cliPath = await getCopilotCliPluginLocation();
		if (cliPath) {
			locations.push({ source: "copilotCli", path: cliPath });
		}
		for (const file of getCxDevAssistVsCodeInstalledJsonFiles(options.homeDir, options.userDataDir)) {
			locations.push({ source: "vscode", path: file });
		}
	}
	if (assistant === undefined || assistant === "claude") {
		const claudePath = getClaudeCodePluginInstallPath(options.homeDir);
		if (claudePath) {
			locations.push({ source: "claudeCode", path: claudePath });
		}
	}
	if (assistant === undefined || assistant === "codex") {
		const codexPath = getCodexPluginInstallPath(options.homeDir);
		if (codexPath) {
			locations.push({ source: "codex", path: codexPath });
		}
	}
	return locations;
}

/** Copilot CLI, VS Code or Claude Code install (or only `assistant`'s). Never throws. */
export async function isCxDevAssistPluginAvailable(options: PluginDetectionOptions = {}, assistant?: SelfHealingAssistant): Promise<boolean> {
	return (await getCxDevAssistInstallLocations(options, assistant)).length > 0;
}

/** True when VS Code itself installed cx-devassist (installed.json). Never throws. */
export async function isCxDevAssistPluginInstalledInVsCode(options: PluginDetectionOptions = {}): Promise<boolean> {
	return (await getCxDevAssistInstallLocations(options)).some(location => location.source === "vscode");
}

const installSourceNames: Record<CxDevAssistInstallSource, string> = {
	copilotCli: "Copilot CLI",
	vscode: "VS Code",
	claudeCode: "Claude Code",
	codex: "Codex",
};

/** "Copilot CLI (<folder>)" / "VS Code (<installed.json or folder>)" / "Claude Code (<folder>)", joined with "; ". */
export function describeInstallLocations(locations: CxDevAssistInstallLocation[]): string {
	return locations
		.map(location => `${installSourceNames[location.source]} (${location.path})`)
		.join("; ");
}

/** Files whose changes may flip the plugin detection. */
export function getPluginDetectionWatchPaths(context?: Pick<vscode.ExtensionContext, "globalStorageUri">): string[] {
	const paths = [getCopilotConfigPath(), getVsCodeInstalledPluginsPath()];
	const userDataDir = getVsCodeUserDataDir(context);
	if (userDataDir) {
		paths.push(...getVsCodeProfileInstalledPluginsPaths(userDataDir), getVsCodeAgentPluginsCachePath(userDataDir));
	}
	paths.push(getClaudeInstalledPluginsPath(), getClaudeSettingsPath(), getCodexConfigPath());
	return paths;
}

export async function getSelfHealingPromptState(context: vscode.ExtensionContext): Promise<SelfHealingPromptState> {
	const copilotInstalled = isCopilotInstalled();
	const claudeInstalled = isClaudeInstalled();
	const codexInstalled = isCodexInstalled();
	const userDataDir = getVsCodeUserDataDir(context);
	// When the "AI Assistant" dropdown names an assistant, only that one's plugin counts.
	const preferred = getPreferredSelfHealingAssistant();
	const pluginInstalled =
		(copilotInstalled && (!preferred || preferred === "copilot") && (await isCxDevAssistPluginAvailable({ userDataDir }, "copilot"))) ||
		(claudeInstalled && (!preferred || preferred === "claude") && (await isCxDevAssistPluginAvailable({ userDataDir }, "claude"))) ||
		(codexInstalled && (!preferred || preferred === "codex") && (await isCxDevAssistPluginAvailable({ userDataDir }, "codex")));
	return {
		selfHealingEnabled: isSelfHealingEnabled(),
		copilotInstalled,
		claudeInstalled,
		codexInstalled,
		pluginInstalled,
		shownThisSession,
	};
}

/** Shows at most one install message per session, only while Self-Healing is ON. Never throws. */
export async function maybeShowSelfHealingPrompt(context: vscode.ExtensionContext): Promise<SelfHealingPrompt> {
	try {
		const prompt = decideSelfHealingPrompt(await getSelfHealingPromptState(context));
		if (!prompt) {
			return undefined;
		}
		shownThisSession = true;
		if (prompt === "installPlugin") {
			// Same popup as the "AI Assistant" dropdown change: names the assistants missing the plugin, or the
			// selected one when it is not installed, with the install and documentation buttons.
			void onSelfHealingTurnedOn(context, currentLogs);
			return prompt;
		}
		// Self-Healing cannot work without an assistant: turn the checkbox off again, as for Codex.
		promptArmed = false;
		await setSelfHealingChecked(false);
		syncIdeOnboardingProperties(currentLogs);
		void vscode.window
			.showInformationMessage(
				selfHealingMessages.installAssistant,
				selfHealingMessages.installCopilotButton,
				selfHealingMessages.installClaudeButton,
				selfHealingMessages.installCodexButton
			)
			.then(async selection => {
				try {
					if (selection === selfHealingMessages.installCopilotButton) {
						await vscode.commands.executeCommand("extension.open", constants.copilotChatExtensionId);
					} else if (selection === selfHealingMessages.installClaudeButton) {
						await vscode.commands.executeCommand("extension.open", constants.claudeChatExtensionId);
					} else if (selection === selfHealingMessages.installCodexButton) {
						await vscode.commands.executeCommand("extension.open", constants.codexChatExtensionId);
					}
				} catch (error) {
					currentLogs?.warn(`Self-Healing prompt action failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			});
		return prompt;
	} catch (error) {
		currentLogs?.warn(`Self-Healing prompt failed: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	}
}

/**
 * Called when the user turns Self-Healing ON, and when the "AI Assistant" dropdown changes while it is
 * already on. Other editors (Cursor, Windsurf, ...) are told it is not supported. An assistant with no
 * Self-Healing plugin: the checkbox is turned off again and the user is told to switch assistants, on
 * both the checkbox toggle and a dropdown change, regardless of `checkPluginStatus`.
 *
 * With `checkPluginStatus` (dropdown changes only; the checkbox toggle passes false — see
 * onSelfHealingCheckboxChanged): every installed assistant (GitHub Copilot, Claude Code, Codex) is checked for
 * the cx-devassist plugin — all have it shows the ready message, any missing shows a popup naming them
 * with install and documentation buttons, and with no assistant extension detected, any plugin install
 * counts. Never throws.
 */
let turnOnRun = 0;

export async function onSelfHealingTurnedOn(
	context: vscode.ExtensionContext,
	logs?: Logs,
	appName: string = vscode.env?.appName ?? "",
	checkPluginStatus = true
): Promise<void> {
	try {
		if (!isSelfHealingSupportedHost(appName)) {
			void vscode.window.showInformationMessage(`${selfHealingMessages.unsupportedEditor} (${appName})`);
			return;
		}
		const choice = getSelfHealingAssistantChoice();
		// An assistant with no Self-Healing plugin: turn the checkbox off and ask the user to switch the assistant.
		if (choice.unsupported) {
			turnOnRun++; // supersedes any in-flight plugin check
			await setSelfHealingChecked(false);
			syncIdeOnboardingProperties(logs ?? currentLogs);
			void vscode.window.showWarningMessage(selfHealingMessages.unsupportedAssistant);
			return;
		}
		// The checkbox toggle does not check the plugin, so it must not cancel an in-flight dropdown check.
		if (!checkPluginStatus) {
			return;
		}
		const run = ++turnOnRun;
		const userDataDir = getVsCodeUserDataDir(context);
		const supportedInstalled = getInstalledSelfHealingAssistants();
		// The "AI Assistant" dropdown names an assistant that is not installed: say so instead of checking another one.
		if (choice.assistant && !supportedInstalled.includes(choice.assistant)) {
			const missingAssistant = choice.assistant;
			const button = installAssistantButton(missingAssistant);
			void vscode.window.showInformationMessage(assistantNotInstalledMessage(missingAssistant), button).then(async selection => {
				if (selection === button) {
					await vscode.commands.executeCommand("extension.open", getSelfHealingAssistantExtensionId(missingAssistant));
				}
			});
			return;
		}
		// The dropdown names an installed assistant: check only that one. Unset: check every installed one.
		const installed = choice.assistant ? [choice.assistant] : supportedInstalled;
		const missing: SelfHealingAssistant[] = [];
		if (installed.length > 0) {
			for (const assistant of installed) {
				if (!(await isCxDevAssistPluginAvailable({ userDataDir }, assistant))) {
					missing.push(assistant);
				}
			}
		} else if (!(await isCxDevAssistPluginAvailable({ userDataDir }))) {
			// No assistant extension detected: the plugin may still be installed for the CLI, so any install counts.
			missing.push(...allSelfHealingAssistants);
		}
		// A newer check (the checkbox or the dropdown changed meanwhile) owns the message: a stale one would pile up as a toast.
		if (run !== turnOnRun) {
			return;
		}
		const enabled = isSelfHealingEnabled();
		if (missing.length === 0) {
			if (enabled) {
				void vscode.window.showInformationMessage(
					installed.includes("codex") ? `${selfHealingMessages.pluginReady} ${selfHealingMessages.codexTrustHint}` : selfHealingMessages.pluginReady
				);
				return;
			}
			// Self-Healing is off but everything it needs is in place: offer to turn it on.
			void vscode.window
				.showInformationMessage(pluginInstalledTurnOnMessage(installed), selfHealingMessages.enableSelfHealingButton)
				.then(async selection => {
					if (selection === selfHealingMessages.enableSelfHealingButton) {
						await enableSelfHealing();
					}
				});
			return;
		}
		// With a single missing assistant the popup installs for exactly that one; with several it installs for all.
		const installTarget: SelfHealingInstallTarget | undefined = installed.length === 0 ? undefined : missing.length === 1 ? missing[0] : "all";
		// Self-Healing is on and the plugin is missing: say what is about to be installed and ask. Declining turns it off again.
		if (enabled && installed.length > 0) {
			const continued = await installCxDevAssistPluginWithConfirmation(context, installTarget);
			if (!continued && run === turnOnRun && isSelfHealingEnabled()) {
				promptArmed = false;
				await setSelfHealingChecked(false);
				syncIdeOnboardingProperties(logs ?? currentLogs);
				void vscode.window.showInformationMessage(turnedOffWithoutPluginMessage(missing));
			}
			return;
		}
		const guideAssistant: SelfHealingAssistant = missing.length === 1 ? missing[0] : "copilot";
		const message = installed.length === 0 ? selfHealingMessages.pluginNeeded : pluginNeededFor(missing);
		void vscode.window
			.showInformationMessage(message, selfHealingMessages.installPluginButton, selfHealingMessages.installationGuideButton)
			.then(async selection => {
				try {
					if (selection === selfHealingMessages.installPluginButton) {
						if (installTarget) {
							await vscode.commands.executeCommand(commands.installCxDevAssistPlugin, installTarget);
						} else {
							await vscode.commands.executeCommand(commands.installCxDevAssistPlugin);
						}
					} else if (selection === selfHealingMessages.installationGuideButton) {
						await vscode.env.openExternal(vscode.Uri.parse(installGuideUrl(guideAssistant)));
					}
				} catch (error) {
					logs?.warn(`Self-Healing install action failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			});
	} catch (error) {
		logs?.warn(`Self-Healing turn-on check failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** The documentation page for installing the plugin with the assistant's own tools. */
function installGuideUrl(assistant: SelfHealingAssistant): string {
	if (assistant === "codex") {
		return DOC_LINKS.codexPluginUrl;
	}
	return assistant === "claude" ? DOC_LINKS.claudePluginUrl : DOC_LINKS.copilotCliPluginUrl;
}

export interface CopilotCliResult {
	ok: boolean;
	output: string;
}

export interface CopilotCliDeps {
	find: () => string | undefined | Promise<string | undefined>;
	run: (exe: string, args: string[], timeoutMs?: number) => Promise<CopilotCliResult>;
	/** Installs the Copilot CLI when it is missing; the installed CLI, or undefined. */
	installCli?: () => Promise<string | undefined>;
}

function isFile(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

/** <folder>/bin/copilot-shim for appRoot and up to four folders above it. */
function getVsCodeCopilotShimDirs(appRoot: string | undefined): string[] {
	const dirs: string[] = [];
	let dir = appRoot;
	for (let i = 0; dir && i < 5; i++) {
		dirs.push(path.join(dir, "bin", "copilot-shim"));
		const parent = path.dirname(dir);
		dir = parent === dir ? undefined : parent;
	}
	return dirs;
}

/**
 * The GitHub Copilot CLI: `copilot` on PATH, else the shim VS Code ships in <install>/bin/copilot-shim,
 * a few folders above vscode.env.appRoot. On Windows copilot.exe is preferred over npm's copilot.cmd.
 */
export function findCopilotCli(
	envPath: string = process.env.PATH ?? "",
	appRoot: string | undefined = vscode.env?.appRoot,
	platform: NodeJS.Platform = process.platform
): string | undefined {
	const names = platform === "win32" ? ["copilot.exe", "copilot.cmd"] : ["copilot"];
	const dirs = [...envPath.split(path.delimiter).filter(Boolean), ...getVsCodeCopilotShimDirs(appRoot)];
	for (const d of dirs) {
		for (const name of names) {
			const candidate = path.join(d, name);
			if (isFile(candidate)) {
				return candidate;
			}
		}
	}
	return undefined;
}

/** Runs the Copilot CLI with fixed arguments and no input. Never rejects. */
export function runCopilotCli(exe: string, args: string[], timeoutMs = 120000): Promise<CopilotCliResult> {
	// A .cmd (npm's copilot.cmd) only runs through the shell; the arguments are constants
	const viaShell = /\.(cmd|bat)$/i.test(exe);
	return new Promise(resolve => {
		try {
			const child = execFile(
				viaShell ? `"${exe}"` : exe,
				args,
				{ shell: viaShell, windowsHide: true, timeout: timeoutMs },
				(error, stdout, stderr) => {
					const output = `${stdout ?? ""}${stderr ?? ""}`.trim();
					resolve({ ok: !error, output: output || (error ? error.message : "") });
				}
			);
			child.stdin?.end();
		} catch (error) {
			resolve({ ok: false, output: error instanceof Error ? error.message : String(error) });
		}
	});
}

/** True for the copilot launcher VS Code ships in <install>/bin/copilot-shim. */
export function isVsCodeCopilotShim(exe: string): boolean {
	return path.basename(path.dirname(exe)).toLowerCase() === "copilot-shim";
}

/** The key=value lines of a `copilot --vscode-shim` result file ([section] lines are skipped). */
export function parseCopilotShimResult(output: string): Map<string, string> {
	const values = new Map<string, string>();
	for (const line of output.split(/\r?\n/)) {
		const index = line.indexOf("=");
		if (index > 0) {
			values.set(line.slice(0, index).trim(), line.slice(index + 1).trim());
		}
	}
	return values;
}

/** The real CLI from `copilot --vscode-shim probe` output: cliPath when cliFound=1. */
export function parseCopilotShimProbe(output: string): string | undefined {
	const values = parseCopilotShimResult(output);
	const cliPath = values.get("cliPath");
	return values.get("cliFound") === "1" && cliPath ? cliPath : undefined;
}

/**
 * Runs `copilot --vscode-shim <args> --result-file <temp file>`. The result file's text, or undefined when the
 * shim wrote none (an older shim without these subcommands).
 */
async function runCopilotShim(
	shim: string,
	args: string[],
	run: CopilotCliDeps["run"],
	timeoutMs?: number
): Promise<{ result: CopilotCliResult; text?: string }> {
	const resultFile = path.join(os.tmpdir(), `cx-copilot-shim-${args[0]}-${process.pid}-${Date.now()}.txt`);
	try {
		const result = await run(shim, ["--vscode-shim", ...args, "--result-file", resultFile], timeoutMs);
		return { result, text: isFile(resultFile) ? fs.readFileSync(resultFile, "utf8") : undefined };
	} finally {
		fs.rmSync(resultFile, { force: true });
	}
}

/**
 * The Copilot CLI to install with. The VS Code shim is only a launcher: with no real CLI behind it, it asks in
 * a terminal to install one, so it is resolved with `copilot --vscode-shim probe`. The real CLI it reports is
 * used; undefined when it reports none. An older shim without the probe is kept as before.
 */
export async function resolveCopilotCli(
	found: string | undefined = findCopilotCli(),
	run: CopilotCliDeps["run"] = runCopilotCli
): Promise<string | undefined> {
	if (!found || !isVsCodeCopilotShim(found)) {
		return found;
	}
	const probe = await runCopilotShim(found, ["probe"], run);
	if (probe.text === undefined) {
		currentLogs?.info(`copilot --vscode-shim probe is not available (${probe.result.output}); using ${found}`);
		return found;
	}
	const cliPath = parseCopilotShimProbe(probe.text);
	currentLogs?.info(cliPath ? `The VS Code Copilot shim reports the GitHub Copilot CLI at ${cliPath}` : "The VS Code Copilot shim reports no GitHub Copilot CLI");
	return cliPath;
}

const defaultCopilotCliDeps: CopilotCliDeps = {
	find: () => resolveCopilotCli(),
	run: runCopilotCli,
};
let copilotCliDeps = defaultCopilotCliDeps;

/** For tests only: replaces how the Copilot CLI is found and run (undefined restores the default). */
export function setCopilotCliDeps(deps?: CopilotCliDeps): void {
	copilotCliDeps = deps ?? defaultCopilotCliDeps;
}

/**
 * The Claude Code CLI: `claude` on PATH, else the native binary the Claude Code VS Code extension ships in
 * <extension folder>/resources/native-binary. On Windows claude.exe is preferred over npm's claude.cmd.
 */
export function findClaudeCli(
	envPath: string = process.env.PATH ?? "",
	extensionPath: string | undefined = vscode.extensions?.getExtension(constants.claudeChatExtensionId)?.extensionPath,
	platform: NodeJS.Platform = process.platform
): string | undefined {
	const names = platform === "win32" ? ["claude.exe", "claude.cmd"] : ["claude"];
	const dirs = envPath.split(path.delimiter).filter(Boolean);
	if (extensionPath) {
		dirs.push(path.join(extensionPath, "resources", "native-binary"));
	}
	for (const d of dirs) {
		for (const name of names) {
			const candidate = path.join(d, name);
			if (isFile(candidate)) {
				return candidate;
			}
		}
	}
	return undefined;
}

const defaultClaudeCliDeps: CopilotCliDeps = {
	find: () => findClaudeCli(),
	run: runCopilotCli,
};
let claudeCliDeps = defaultClaudeCliDeps;

/** For tests only: replaces how the Claude Code CLI is found and run (undefined restores the default). */
export function setClaudeCliDeps(deps?: CopilotCliDeps): void {
	claudeCliDeps = deps ?? defaultClaudeCliDeps;
}

/**
 * The Codex CLI: `codex` on PATH, else the native binary the Codex VS Code extension ships in
 * <extension folder>/bin/<platform>/codex(.exe). On Windows codex.exe is preferred over npm's codex.cmd.
 */
export function findCodexCli(
	envPath: string = process.env.PATH ?? "",
	extensionPath: string | undefined = vscode.extensions?.getExtension(constants.codexChatExtensionId)?.extensionPath,
	platform: NodeJS.Platform = process.platform
): string | undefined {
	const names = platform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
	const dirs = envPath.split(path.delimiter).filter(Boolean);
	if (extensionPath) {
		try {
			const binDir = path.join(extensionPath, "bin");
			for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
				if (entry.isDirectory()) {
					dirs.push(path.join(binDir, entry.name));
				}
			}
		} catch {
			// the extension ships no bin folder: PATH only
		}
	}
	for (const d of dirs) {
		for (const name of names) {
			const candidate = path.join(d, name);
			if (isFile(candidate)) {
				return candidate;
			}
		}
	}
	return undefined;
}

const defaultCodexCliDeps: CopilotCliDeps = {
	find: () => findCodexCli(),
	run: runCopilotCli,
};
let codexCliDeps = defaultCodexCliDeps;

/** For tests only: replaces how the Codex CLI is found and run (undefined restores the default). */
export function setCodexCliDeps(deps?: CopilotCliDeps): void {
	codexCliDeps = deps ?? defaultCodexCliDeps;
}

function cliDepsFor(assistant: SelfHealingAssistant): CopilotCliDeps {
	if (assistant === "codex") {
		return codexCliDeps;
	}
	return assistant === "claude" ? claudeCliDeps : copilotCliDeps;
}

function cliInstallArgsFor(assistant: SelfHealingAssistant): readonly (readonly string[])[] {
	if (assistant === "codex") {
		return constants.cxDevAssistCodexPluginCliInstallArgs;
	}
	return assistant === "claude" ? constants.cxDevAssistClaudePluginCliInstallArgs : constants.cxDevAssistPluginCliInstallArgs;
}

/** `<cli> plugin marketplace add ...`, then `<cli> plugin install|add ...`; the install result decides. */
async function installWithAssistantCli(assistant: SelfHealingAssistant, cli: string): Promise<CopilotCliResult> {
	const deps = cliDepsFor(assistant);
	const [addArgs, installArgs] = cliInstallArgsFor(assistant) as string[][];
	const added = await deps.run(cli, addArgs);
	if (!added.ok) {
		// Usually the marketplace is already added; the install below reports any real problem
		currentLogs?.info(`${assistant} ${addArgs.join(" ")}: ${added.output}`);
	}
	return deps.run(cli, installArgs);
}

/** "...is already installed: Copilot CLI (<folder>)." or "...is already installed." */
export function alreadyInstalledMessage(locations: CxDevAssistInstallLocation[]): string {
	return locations.length > 0
		? `${selfHealingMessages.pluginAlreadyInstalled}: ${describeInstallLocations(locations)}.`
		: `${selfHealingMessages.pluginAlreadyInstalled}.`;
}

/** Turns on the Self-Healing setting (application scope, so Global). */
async function enableSelfHealing(): Promise<void> {
	await setSelfHealingChecked(true);
}

/** Ignores the settings event fired by our own checkbox update. */
let ignoreSelfHealingSettingChange = 0;

/** Sets the Enable Self-Healing checkbox. No-op when it already has that value. */
async function setSelfHealingChecked(value: boolean): Promise<void> {
	if (isSelfHealingEnabled() === value) {
		return;
	}
	const configuration = vscode.workspace.getConfiguration(constants.getSelfHealingConfigSection());
	if (typeof configuration.update !== "function") {
		return;
	}
	ignoreSelfHealingSettingChange++;
	try {
		await configuration.update(constants.activateSelfHealing, value, vscode.ConfigurationTarget.Global);
	} finally {
		setTimeout(() => {
			ignoreSelfHealingSettingChange = Math.max(0, ignoreSelfHealingSettingChange - 1);
		}, 0);
	}
}

/**
 * The checkbox is off while signed out. Remember the signed-in value first, and do not replace a
 * remembered value with the off state this function just applied.
 */
async function rememberAndClearSelfHealingCheckbox(context: vscode.ExtensionContext): Promise<void> {
	const key = constants.getSelfHealingSavedStateKey();
	const current = isSelfHealingEnabled();
	const saved = context.globalState.get<boolean>(key);
	if (current || typeof saved !== "boolean") {
		await context.globalState.update(key, current);
	}
	await setSelfHealingChecked(false);
}

/** Puts the remembered checkbox value back. The checkbox is the source of truth again once signed in. */
async function restoreSelfHealingCheckbox(context: vscode.ExtensionContext): Promise<void> {
	const key = constants.getSelfHealingSavedStateKey();
	const saved = context.globalState.get<boolean>(key);
	if (typeof saved !== "boolean") {
		return;
	}
	await setSelfHealingChecked(saved);
	await context.globalState.update(key, undefined);
}

/** The assistants that have the plugin, in a fixed order, from the places it was found. */
export function assistantsFromInstallLocations(locations: CxDevAssistInstallLocation[]): SelfHealingAssistant[] {
	const assistants: SelfHealingAssistant[] = [];
	const has = (source: CxDevAssistInstallSource) => locations.some(location => location.source === source);
	if (has("copilotCli") || has("vscode")) {
		assistants.push("copilot");
	}
	if (has("claudeCode")) {
		assistants.push("claude");
	}
	if (has("codex")) {
		assistants.push("codex");
	}
	return assistants;
}

/**
 * The Self-Healing state sentence for the assistants that have the plugin ("GitHub Copilot and Codex"). Codex
 * gets a reminder to trust its hooks, because Codex skips plugin hooks until they are trusted. Without any
 * assistant (nothing detected) it keeps the general sentence.
 */
export function selfHealingStateMessage(kind: "active" | "off", assistants?: SelfHealingAssistant[]): string {
	const general = kind === "active" ? selfHealingMessages.selfHealingActive : selfHealingMessages.selfHealingOff;
	if (!assistants || assistants.length === 0) {
		return general;
	}
	const names = assistants.map(assistant => selfHealingAssistantNames[assistant]);
	const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
	const sentence =
		kind === "active"
			? `Self-Healing is active for code generated by ${list} in VS Code.`
			: `Turn on Self-Healing to automatically fix code generated by ${list} in VS Code.`;
	return kind === "active" && assistants.includes("codex") ? `${sentence} ${selfHealingMessages.codexTrustHint}` : sentence;
}

/**
 * Shows a plugin-installed message followed by the Self-Healing state. No buttons while Self-Healing is on;
 * an Enable Self-Healing button while it is off. `assistants` limits the state sentence to those that have the plugin.
 */
async function showPluginInstalledMessage(baseMessage: string, assistants?: SelfHealingAssistant[]): Promise<void> {
	if (isSelfHealingEnabled()) {
		await vscode.window.showInformationMessage(`${baseMessage} ${selfHealingStateMessage("active", assistants)}`);
		return;
	}
	if (!isIdeOnboardingAuthenticated()) {
		// Enabling would only bounce off the sign-in check, so say what to do instead of offering the button.
		await vscode.window.showInformationMessage(`${baseMessage} ${selfHealingMessages.selfHealingSignInToEnable}`);
		return;
	}
	const selection = await vscode.window.showInformationMessage(
		`${baseMessage} ${selfHealingStateMessage("off", assistants)}`,
		selfHealingMessages.enableSelfHealingButton
	);
	if (selection === selfHealingMessages.enableSelfHealingButton) {
		await enableSelfHealing();
	}
}

/** The plugin was installed (or reported) by this extension: no second "installed" confirmation from the watchers. */
function markPluginInstalled(): void {
	pluginDetected = true;
	installedConfirmationShown = true;
}

/**
 * Called when a watched plugin file changes: shows the "installed" confirmation once when cx-devassist goes
 * from not detected to detected (installed from VS Code's plugin browser or with the Copilot CLI) while
 * logged in. Never throws.
 */
export async function onPluginDetectionChanged(context: Pick<vscode.ExtensionContext, "globalStorageUri">): Promise<void> {
	try {
		const locations = await getCxDevAssistInstallLocations({ userDataDir: getVsCodeUserDataDir(context) });
		const detected = locations.length > 0;
		const wasDetected = pluginDetected;
		pluginDetected = detected;
		if (detected && wasDetected === false && isIdeOnboardingAuthenticated() && !installedConfirmationShown) {
			installedConfirmationShown = true;
			await showPluginInstalledMessage(selfHealingMessages.pluginInstalledDetected, assistantsFromInstallLocations(locations));
		}
	} catch (error) {
		currentLogs?.warn(`Self-Healing plugin detection failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

type InstallStatus = "installed" | "already" | "noCli" | "failed" | "assistantMissing";

interface InstallOutcome {
	assistant: SelfHealingAssistant;
	status: InstallStatus;
}

/**
 * Which assistants an install request is for: the one asked for; every installed one for "all"; otherwise the
 * one the "AI Assistant" dropdown names when it is installed, else every installed one. With no assistant
 * extension detected it keeps the earlier behaviour (the Copilot CLI), or uses the Claude Code CLI when that
 * is the only CLI there is.
 */
async function resolveInstallTargets(requested?: SelfHealingInstallTarget): Promise<SelfHealingAssistant[]> {
	if (requested === "copilot" || requested === "claude" || requested === "codex") {
		return [requested];
	}
	const installed = getInstalledSelfHealingAssistants();
	if (requested !== "all") {
		const preferred = getPreferredSelfHealingAssistant();
		if (preferred && installed.includes(preferred)) {
			return [preferred];
		}
	}
	if (installed.length > 0) {
		return installed;
	}
	if (!(await copilotCliDeps.find())) {
		if (await claudeCliDeps.find()) {
			return ["claude"];
		}
		if (await codexCliDeps.find()) {
			return ["codex"];
		}
	}
	return ["copilot"];
}

/** Installs the plugin for one assistant with its CLI. No messages; the outcome says what happened. */
async function installForAssistant(
	assistant: SelfHealingAssistant,
	context: Pick<vscode.ExtensionContext, "globalStorageUri"> | undefined,
	explicit: boolean
): Promise<InstallOutcome> {
	const name = selfHealingAssistantNames[assistant];
	const locations = await getCxDevAssistInstallLocations({ userDataDir: getVsCodeUserDataDir(context) }, assistant);
	if (locations.length > 0) {
		currentLogs?.info(alreadyInstalledMessage(locations));
		return { assistant, status: "already" };
	}
	const cli = await cliDepsFor(assistant).find();
	if (!cli) {
		if (explicit && !isSelfHealingAssistantInstalled(assistant)) {
			currentLogs?.info(`${name} is not installed; cannot install the Checkmarx Dev Assist Plugin for it`);
			return { assistant, status: "assistantMissing" };
		}
		currentLogs?.info(`${name} CLI not available; showing documentation link for installing cx-devassist`);
		return { assistant, status: "noCli" };
	}
	const title = assistant === "copilot" ? selfHealingMessages.installingPlugin : `Installing the Checkmarx Dev Assist Plugin for ${name}...`;
	const result = await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title },
		() => installWithAssistantCli(assistant, cli)
	);
	if (result.ok) {
		currentLogs?.info(`Installed the Checkmarx Dev Assist Plugin with ${name} CLI at ${cli}`);
		markPluginInstalled();
		return { assistant, status: "installed" };
	}
	if (/already installed/i.test(result.output)) {
		markPluginInstalled();
		return { assistant, status: "already" };
	}
	currentLogs?.error(`${selfHealingMessages.pluginInstallFailed} ${result.output}`);
	currentLogs?.info("Plugin installation failed; showing documentation link for manual installation");
	return { assistant, status: "failed" };
}

async function openInstallGuide(assistant: SelfHealingAssistant): Promise<void> {
	await vscode.env.openExternal(vscode.Uri.parse(installGuideUrl(assistant)));
}

/** The messages for the install of ONE assistant. For GitHub Copilot they are the ones Self-Healing always showed. */
async function reportInstallOutcome(outcome: InstallOutcome): Promise<void> {
	const { assistant } = outcome;
	switch (outcome.status) {
		case "already":
			await showPluginInstalledMessage(selfHealingMessages.pluginAlreadyInstalled, [assistant]);
			return;
		case "installed":
			void vscode.window.showInformationMessage(
				assistant === "codex"
					? selfHealingMessages.pluginInstalledCodex
					: assistant === "claude"
						? selfHealingMessages.pluginInstalledClaude
						: selfHealingMessages.pluginInstalled
			);
			return;
		case "noCli": {
			const selection = await vscode.window.showInformationMessage(
				assistant === "codex"
					? selfHealingMessages.codexCliMissing
					: assistant === "claude"
						? selfHealingMessages.claudeCliMissing
						: selfHealingMessages.copilotCliMissing,
				selfHealingMessages.installationGuideButton
			);
			if (selection === selfHealingMessages.installationGuideButton) {
				await openInstallGuide(assistant);
			}
			return;
		}
		case "failed": {
			const selection = await vscode.window.showWarningMessage(
				assistant === "codex"
					? selfHealingMessages.installFailedGuideCodex
					: assistant === "claude"
						? selfHealingMessages.installFailedGuideClaude
						: selfHealingMessages.installFailedGuide,
				selfHealingMessages.installationGuideButton,
				selfHealingMessages.showLogsButton
			);
			if (selection === selfHealingMessages.installationGuideButton) {
				await openInstallGuide(assistant);
			} else if (selection === selfHealingMessages.showLogsButton) {
				currentLogs?.show();
			}
			return;
		}
		case "assistantMissing": {
			const button = installAssistantButton(assistant);
			const selection = await vscode.window.showInformationMessage(assistantNotInstalledMessage(assistant), button);
			if (selection === button) {
				await vscode.commands.executeCommand("extension.open", getSelfHealingAssistantExtensionId(assistant));
			}
			return;
		}
	}
}

const installStatusText: Record<InstallStatus, string> = {
	installed: "installed",
	already: "already installed",
	noCli: "CLI not available",
	failed: "could not install",
	assistantMissing: "not installed",
};

/** One message for the install of several assistants at once. */
async function reportInstallSummary(outcomes: InstallOutcome[]): Promise<void> {
	const parts = outcomes.map(outcome => `${selfHealingAssistantNames[outcome.assistant]}: ${installStatusText[outcome.status]}`);
	const text = `Checkmarx Dev Assist Plugin - ${parts.join("; ")}.`;
	const problem = outcomes.find(outcome => outcome.status === "noCli" || outcome.status === "failed" || outcome.status === "assistantMissing");
	if (problem) {
		const selection = await vscode.window.showWarningMessage(text, selfHealingMessages.installationGuideButton);
		if (selection === selfHealingMessages.installationGuideButton) {
			await openInstallGuide(problem.assistant);
		}
		return;
	}
	const withPlugin = outcomes.filter(outcome => outcome.status === "installed" || outcome.status === "already").map(outcome => outcome.assistant);
	await showPluginInstalledMessage(text, withPlugin);
}

/**
 * Installs cx-devassist silently, without asking first, for GitHub Copilot, Claude Code and/or Codex (see
 * resolveInstallTargets). An existing install is reported instead of installing again; otherwise it installs
 * with the assistant's own CLI (`copilot plugin ...` / `claude plugin ...` / `codex plugin ...`, which VS Code and the terminal
 * share). Without that CLI, or when the install fails, it shows a message with the installation guide link.
 * One assistant gets its own messages; several get one summary. Never throws.
 */
export async function installCxDevAssistPluginInVsCode(
	context?: Pick<vscode.ExtensionContext, "globalStorageUri">,
	requested?: SelfHealingInstallTarget
): Promise<void> {
	try {
		const targets = await resolveInstallTargets(requested);
		const explicit = requested === "copilot" || requested === "claude" || requested === "codex";
		const outcomes: InstallOutcome[] = [];
		for (const assistant of targets) {
			outcomes.push(await installForAssistant(assistant, context, explicit));
		}
		if (outcomes.length === 1) {
			await reportInstallOutcome(outcomes[0]);
		} else {
			await reportInstallSummary(outcomes);
		}
	} catch (error) {
		currentLogs?.error(`${selfHealingMessages.pluginInstallFailed} ${error instanceof Error ? error.message : String(error)}`);
	}
}

let installInProgress = false;

/**
 * The install link, the install buttons and the checkbox all come here: before anything is installed the user is
 * told which assistant gets the plugin and which commands run, and can continue, open the guide or cancel.
 * Returns false when the user did not continue (cancelled, or opened the guide), true otherwise (installed, already
 * installed, or the install ran and reported its own result). Never throws.
 */
export async function installCxDevAssistPluginWithConfirmation(
	context?: Pick<vscode.ExtensionContext, "globalStorageUri">,
	requested?: SelfHealingInstallTarget
): Promise<boolean> {
	try {
		const targets = await resolveInstallTargets(requested);
		const missing: SelfHealingAssistant[] = [];
		for (const assistant of targets) {
			if ((await getCxDevAssistInstallLocations({ userDataDir: getVsCodeUserDataDir(context) }, assistant)).length === 0) {
				missing.push(assistant);
			}
		}
		if (missing.length > 0) {
			const selection = await vscode.window.showInformationMessage(
				installConfirmationTitle(missing),
				{ modal: true, detail: installConfirmationDetail(missing) },
				selfHealingInstallMessages.installButton,
				selfHealingMessages.installationGuideButton
			);
			if (selection === selfHealingMessages.installationGuideButton) {
				await openInstallGuide(missing[0]);
				return false;
			}
			if (selection !== selfHealingInstallMessages.installButton) {
				return false;
			}
		}
		if (installInProgress) {
			void vscode.window.showInformationMessage(selfHealingInstallMessages.inProgress);
			return true;
		}
		installInProgress = true;
		try {
			await installCxDevAssistPluginInVsCode(context, requested);
		} finally {
			installInProgress = false;
		}
		return true;
	} catch (error) {
		currentLogs?.error(`${selfHealingMessages.pluginInstallFailed} ${error instanceof Error ? error.message : String(error)}`);
		return false;
	}
}

/**
 * Checkmarx Self-Healing drives the cx-devassist plugin inside GitHub Copilot, Claude Code and Codex in Visual Studio
 * Code (stable and Insiders) only. The same extension also runs in VS Code forks (Cursor, Windsurf, Kiro,
 * Devin, ...), where it must do nothing: above all it must not write the shared
 * ~/.checkmarx/cx-onboarding-ide.properties, or a fork's setting would overwrite the user's VS Code choice.
 */
export function isSelfHealingSupportedHost(appName: string = vscode.env?.appName ?? ""): boolean {
	return appName.toLowerCase().includes(constants.vsCodeAgentOrginalName.toLowerCase());
}

/**
 * Called at the end of a successful login: keeps the user's Self-Healing choice, writes the settings to the
 * file, then evaluates the install messages.
 */
export async function onSelfHealingPostAuth(context: vscode.ExtensionContext, logs?: Logs): Promise<void> {
	if (!isSelfHealingSupportedHost()) {
		return;
	}
	setIdeOnboardingAuthenticated(true);
	await restoreSelfHealingCheckbox(context);
	syncIdeOnboardingProperties(logs ?? currentLogs);
}

/**
 * Called on logout: the checkbox is turned off and the file says Self-Healing and every scanner are OFF.
 * The checkbox value from this session is restored on the next login. Never throws.
 */
export async function onSelfHealingLogout(logs?: Logs, context?: vscode.ExtensionContext): Promise<void> {
	if (!isSelfHealingSupportedHost()) {
		return;
	}
	const wasEnabled = isSelfHealingEnabled();
	setIdeOnboardingAuthenticated(false);
	promptArmed = false;
	syncIdeOnboardingProperties(logs ?? currentLogs);
	if (wasEnabled) {
		void vscode.window.showInformationMessage(selfHealingMessages.selfHealingTurnedOffOnLogout);
	}
	const stored = context ?? selfHealingContext;
	if (stored) {
		try {
			await rememberAndClearSelfHealingCheckbox(stored);
		} catch (error) {
			(logs ?? currentLogs)?.warn(`Could not clear the Self-Healing checkbox: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

/** Logged in when the credential is stored; re-syncs the file. Covers activation and other windows. */
async function syncAuthFromSecrets(context: vscode.ExtensionContext, logs: Logs): Promise<void> {
	let token: string | undefined;
	try {
		token = await context.secrets.get(constants.getAuthCredentialSecretKey());
	} catch (error) {
		logs.warn(`Could not read the Checkmarx credential: ${error instanceof Error ? error.message : String(error)}`);
	}
	try {
		if (token) {
			setIdeOnboardingAuthenticated(true);
			await restoreSelfHealingCheckbox(context);
		} else {
			setIdeOnboardingAuthenticated(false);
			await rememberAndClearSelfHealingCheckbox(context);
		}
	} catch (error) {
		logs.warn(`Could not update the Self-Healing checkbox: ${error instanceof Error ? error.message : String(error)}`);
	}
	syncIdeOnboardingProperties(logs);
}

/**
 * Registers the install command, the settings listener and the plugin file watchers
 * (~/.copilot/config.json, ~/.vscode/agent-plugins/installed.json, <user-data>/agentPlugins/cache.json),
 * and writes the properties file once on activation, as logged in or logged out.
 */
export function registerSelfHealing(context: vscode.ExtensionContext, logs: Logs): void {
	selfHealingContext = context;
	currentLogs = logs;
	if (!isSelfHealingSupportedHost()) {
		// VS Code forks: only the command declared in package.json, explaining it is VS Code only. No
		// file write, listeners, watchers, install messages or telemetry.
		context.subscriptions.push(
			vscode.commands.registerCommand(commands.installCxDevAssistPlugin, () =>
				vscode.window.showInformationMessage(selfHealingMessages.vsCodeOnly)
			)
		);
		// Only tell the user, and untick the box so it does not look active; nothing is written to the properties file.
		if (typeof vscode.workspace.onDidChangeConfiguration === "function") {
			context.subscriptions.push(
				vscode.workspace.onDidChangeConfiguration(event => {
					if (!event.affectsConfiguration(getIdeOnboardingConfigKeys()[0]) || ignoreSelfHealingSettingChange > 0 || !isSelfHealingEnabled()) {
						return;
					}
					void (async () => {
						try {
							await setSelfHealingChecked(false);
						} catch (error) {
							logs.warn(`Could not clear the Self-Healing checkbox: ${error instanceof Error ? error.message : String(error)}`);
						}
						void vscode.window.showInformationMessage(`${selfHealingMessages.unsupportedEditor} (${vscode.env?.appName ?? ""})`);
					})();
				})
			);
		}
		return;
	}
	try {
		registerSelfHealingListeners(context, logs);
	} catch (error) {
		logs.error(`Failed to register Checkmarx Self-Healing: ${error instanceof Error ? error.message : String(error)}`);
	}
	void syncAuthFromSecrets(context, logs);
}

/** Reads the stored sign-in. A missing credential means signed out. */
async function hasStoredSignIn(context: vscode.ExtensionContext, logs: Logs): Promise<boolean> {
	try {
		const token = await context.secrets.get(constants.getAuthCredentialSecretKey());
		const signedIn = !!token;
		setIdeOnboardingAuthenticated(signedIn);
		return signedIn;
	} catch (error) {
		logs.warn(`Could not read the Checkmarx credential: ${error instanceof Error ? error.message : String(error)}`);
		return isIdeOnboardingAuthenticated();
	}
}

/**
 * Click on Enable Self-Healing. Signed out: the box is turned off again and the user is asked to sign in.
 * Signed in: the properties file follows the checkbox, and onSelfHealingTurnedOn only catches an
 * unsupported assistant (Codex). The install popup comes from maybeShowSelfHealingPrompt, and when nothing is
 * missing the "you're all set" message is shown. The "AI Assistant" dropdown changing while Self-Healing is
 * already on re-checks the plugin separately (see registerSelfHealingListeners).
 */
async function onSelfHealingCheckboxChanged(context: vscode.ExtensionContext, logs: Logs): Promise<void> {
	try {
		const enabled = isSelfHealingEnabled();
		if (!await hasStoredSignIn(context, logs)) {
			if (enabled) {
				await setSelfHealingChecked(false);
				void vscode.window.showInformationMessage(selfHealingMessages.signInRequired);
			}
			return;
		}
		syncIdeOnboardingProperties(logs);
		if (enabled) {
			// Checking the box first catches an unsupported assistant, without the plugin ready message.
			await onSelfHealingTurnedOn(context, logs, undefined, false);
			// An unsupported assistant turns the box off again: do not arm (or show) the install prompt for a disabled feature.
			promptArmed = isSelfHealingEnabled();
			if (promptArmed) {
				// At most one install popup per session: no assistant installed, or the plugin missing for the selected one.
				shownThisSession = false; // every tick of the box shows the install popup again
				// An install popup means something is missing; no popup means every check passed: say Self-Healing is ready.
				const prompt = await maybeShowSelfHealingPrompt(context);
				if (!prompt && isSelfHealingEnabled()) {
					void vscode.window.showInformationMessage(selfHealingMessages.pluginReady);
				}
			}
		}
	} catch (error) {
		logs.warn(`Could not apply the Self-Healing checkbox: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function registerSelfHealingListeners(context: vscode.ExtensionContext, logs: Logs): void {
	context.subscriptions.push(
		vscode.commands.registerCommand(commands.installCxDevAssistPlugin, (target?: unknown) =>
			installCxDevAssistPluginWithConfirmation(context, parseSelfHealingInstallTarget(target))
		)
	);

	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration(event => {
			// Changing the "AI Assistant" dropdown while Self-Healing is on re-checks the plugin for that assistant.
			if (
				event.affectsConfiguration(`${constants.getAiAssistantConfigSection()}.${constants.aiAssistantConfigKey}`) &&
				isIdeOnboardingAuthenticated()
			) {
				void onSelfHealingTurnedOn(context, logs);
			}
			const keys = getIdeOnboardingConfigKeys();
			if (!keys.some(key => event.affectsConfiguration(key))) {
				return;
			}
			if (ignoreSelfHealingSettingChange > 0) {
				return;
			}
			if (event.affectsConfiguration(keys[0])) {
				void onSelfHealingCheckboxChanged(context, logs);
			}
			if (keys.slice(1).some(key => event.affectsConfiguration(key))) {
				syncIdeOnboardingProperties(logs);
			}
		})
	);

	context.subscriptions.push(
		context.secrets.onDidChange(event => {
			if (event.key === constants.getAuthCredentialSecretKey()) {
				void syncAuthFromSecrets(context, logs);
			}
		})
	);

	void isCxDevAssistPluginAvailable({ userDataDir: getVsCodeUserDataDir(context) }).then(detected => {
		pluginDetected = detected;
	});
	const listener = () => {
		void onPluginDetectionChanged(context);
		if (promptArmed) {
			void maybeShowSelfHealingPrompt(context);
		}
	};
	for (const watchPath of getPluginDetectionWatchPaths(context)) {
		try {
			fs.watchFile(watchPath, { interval: 5000, persistent: false }, listener);
			context.subscriptions.push({ dispose: () => fs.unwatchFile(watchPath, listener) });
		} catch (error) {
			logs.warn(`Failed to watch ${watchPath}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

/** For tests only. */
export function resetSelfHealingSessionState(): void {
	shownThisSession = false;
	promptArmed = false;
	setIdeOnboardingAuthenticated(false);
	pluginDetected = undefined;
	installedConfirmationShown = false;
	selfHealingContext = undefined;
	ignoreSelfHealingSettingChange = 0;
}

/** For tests only: the last plugin detection result, as seen at registration or by the file watchers. */
export function setPluginDetectedForTests(value: boolean | undefined): void {
	pluginDetected = value;
}
