import "../mocks/vscode-mock";
import { expect } from "chai";
import * as sinon from "sinon";
import * as path from "path";
import * as os from "os";
import { mock } from "../mocks/vscode-mock";
import {
	assistantNotInstalledMessage,
	findCodexCli,
	getCodexConfigPath,
	getCodexPluginInstallPath,
	getCxDevAssistInstallLocations,
	getInstalledSelfHealingAssistants,
	getPluginDetectionWatchPaths,
	getSelfHealingAssistantChoice,
	installCxDevAssistPluginInVsCode,
	isCxDevAssistPluginAvailable,
	parseCodexCxDevAssistPlugins,
	parseSelfHealingInstallTarget,
	pluginNeededFor,
	resetSelfHealingSessionState,
	selfHealingMessages,
	setClaudeCliDeps,
	setCodexCliDeps,
	setCopilotCliDeps,
} from "../../services/selfHealing";
import { constants } from "../../utils/common/constants";
import { DOC_LINKS } from "../../constants/documentation";
import { setExtensionConfig, resetExtensionConfig } from "../../config/extensionConfig";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs: typeof import("fs") = require("fs");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const osAny: any = require("os");

const KEY = "cx-devassist@cx-devassist-marketplace";

describe("Checkmarx Self-Healing for Codex", () => {
	let sandbox: sinon.SinonSandbox;
	let homeDir: string;
	let originalHomedir: () => string;
	let originalCodexHome: string | undefined;

	const writeFile = (filePath: string, text: string) => {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, text, "utf8");
	};

	/** The installed copy Codex keeps in ~/.codex/plugins/cache/<marketplace>/<plugin>. */
	const installCodexPlugin = (toml = `[plugins."${KEY}"]\nenabled = true\n`) => {
		const folder = path.join(homeDir, ".codex", "plugins", "cache", "cx-devassist-marketplace", "cx-devassist");
		fs.mkdirSync(folder, { recursive: true });
		writeFile(getCodexConfigPath(homeDir), toml);
		return folder;
	};

	const installExtensions = (...ids: string[]) =>
		sandbox.stub(mock.extensions, "getExtension").callsFake((id: string) => (ids.includes(id) ? ({ id } as any) : undefined));

	const stubDropdown = (value: string | undefined) =>
		sandbox.stub(mock.workspace, "getConfiguration").callsFake(() => ({
			get: (key: string, def?: unknown) => (key === constants.aiAssistantConfigKey ? value : def),
		}) as any);

	const ok = () => sinon.stub().resolves({ ok: true, output: "" });

	beforeEach(() => {
		sandbox = sinon.createSandbox();
		homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cx-self-heal-codex-"));
		originalHomedir = osAny.homedir;
		osAny.homedir = () => homeDir;
		originalCodexHome = process.env.CODEX_HOME;
		delete process.env.CODEX_HOME;
		resetSelfHealingSessionState();
		const none = { find: () => undefined, run: () => Promise.resolve({ ok: false, output: "not in tests" }) };
		setCopilotCliDeps(none);
		setClaudeCliDeps(none);
		setCodexCliDeps(none);
		setExtensionConfig({
			extensionId: "ast-results",
			commandPrefix: "ast-results",
			viewContainerPrefix: "ast",
			displayName: "Checkmarx",
			extensionType: "checkmarx",
		});
	});

	afterEach(() => {
		sandbox.restore();
		setCopilotCliDeps();
		setClaudeCliDeps();
		setCodexCliDeps();
		resetExtensionConfig();
		osAny.homedir = originalHomedir;
		if (originalCodexHome === undefined) {
			delete process.env.CODEX_HOME;
		} else {
			process.env.CODEX_HOME = originalCodexHome;
		}
		fs.rmSync(homeDir, { recursive: true, force: true });
	});

	describe("assistant choice", () => {
		it("accepts codex as an install target and as the dropdown value", () => {
			expect(parseSelfHealingInstallTarget(" Codex ")).to.equal("codex");
			expect(parseSelfHealingInstallTarget(["codex"])).to.equal("codex");
			stubDropdown("Codex");
			expect(getSelfHealingAssistantChoice()).to.deep.equal({ assistant: "codex", unsupported: false });
		});

		it("lists Codex last among the installed assistants", () => {
			installExtensions(constants.codexChatExtensionId, constants.copilotChatExtensionId);
			expect(getInstalledSelfHealingAssistants()).to.deep.equal(["copilot", "codex"]);
		});

		it("names Codex in the messages", () => {
			expect(pluginNeededFor(["claude", "codex"])).to.include("Claude Code and Codex");
			expect(assistantNotInstalledMessage("codex")).to.equal("Codex is not installed. Install it to use Checkmarx Self-Healing with it.");
			expect(selfHealingMessages.installAssistant).to.include("Codex");
			expect(selfHealingMessages.pluginInstalledCodex).to.include("Settings -> Hooks");
		});
	});

	describe("plugin detection", () => {
		it("parses the cx-devassist tables of config.toml and their enabled flag", () => {
			const toml = [
				'[plugins."cx-devassist@a"]',
				"enabled = true",
				"[plugins.'cx-devassist@b']",
				"enabled = false",
				'[plugins."other@a"]',
				"enabled = true",
				'[hooks.state."cx-devassist@a:hooks/hooks.json:stop:0:0"]',
				"enabled = false",
			].join("\r\n");
			expect(parseCodexCxDevAssistPlugins("﻿" + toml)).to.deep.equal([
				{ key: "cx-devassist@a", enabled: true },
				{ key: "cx-devassist@b", enabled: false },
			]);
		});

		it("detects an enabled plugin whose cached folder exists", async () => {
			const folder = installCodexPlugin();
			expect(getCodexPluginInstallPath(homeDir)).to.equal(folder);
			expect(await isCxDevAssistPluginAvailable({ homeDir }, "codex")).to.equal(true);
			expect(await getCxDevAssistInstallLocations({ homeDir }, "codex")).to.deep.equal([{ source: "codex", path: folder }]);
			expect(await isCxDevAssistPluginAvailable({ homeDir }, "claude")).to.equal(false);
		});

		it("does not detect a disabled plugin, a missing cache folder or a missing config", async () => {
			installCodexPlugin(`[plugins."${KEY}"]\nenabled = false\n`);
			expect(getCodexPluginInstallPath(homeDir)).to.equal(undefined);
			fs.rmSync(path.join(homeDir, ".codex", "plugins"), { recursive: true, force: true });
			writeFile(getCodexConfigPath(homeDir), `[plugins."${KEY}"]\nenabled = true\n`);
			expect(getCodexPluginInstallPath(homeDir)).to.equal(undefined);
			fs.rmSync(getCodexConfigPath(homeDir));
			expect(getCodexPluginInstallPath(homeDir)).to.equal(undefined);
		});

		it("watches config.toml", () => {
			expect(getPluginDetectionWatchPaths()).to.include(getCodexConfigPath());
		});

		it("honours CODEX_HOME for the real home folder", () => {
			osAny.homedir = originalHomedir;
			process.env.CODEX_HOME = path.join(homeDir, "custom");
			expect(getCodexConfigPath()).to.equal(path.join(homeDir, "custom", "config.toml"));
		});
	});

	describe("finding the Codex CLI", () => {
		it("finds codex on PATH, else the binary the Codex extension ships under bin/<platform>", () => {
			const onPath = path.join(homeDir, "p");
			writeFile(path.join(onPath, "codex"), "x");
			expect(findCodexCli(onPath, undefined, "linux")).to.equal(path.join(onPath, "codex"));
			const ext = path.join(homeDir, "ext");
			writeFile(path.join(ext, "bin", "windows-x86_64", "codex.exe"), "x");
			expect(findCodexCli("", ext, "win32")).to.equal(path.join(ext, "bin", "windows-x86_64", "codex.exe"));
			expect(findCodexCli("", path.join(homeDir, "nothing"), "win32")).to.equal(undefined);
		});
	});

	describe("installing", () => {
		it("adds the marketplace, then installs with `codex plugin add`", async () => {
			const run = ok();
			setCodexCliDeps({ find: () => "codex", run });
			const info = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
			sandbox.stub(mock.window, "withProgress").callsFake(((_o: unknown, task: () => Promise<unknown>) => task()) as any);
			await installCxDevAssistPluginInVsCode({ globalStorageUri: { fsPath: path.join(homeDir, "x") } as any }, "codex");
			expect(run.firstCall.args).to.deep.equal(["codex", ["plugin", "marketplace", "add", "Checkmarx/cx-agentic-ai"]]);
			expect(run.secondCall.args).to.deep.equal(["codex", ["plugin", "add", KEY]]);
			expect(info.args.some((args: any[]) => args[0] === selfHealingMessages.pluginInstalledCodex)).to.equal(true);
		});

		it("does not install again when the plugin is already there", async () => {
			installCodexPlugin();
			const run = ok();
			setCodexCliDeps({ find: () => "codex", run });
			sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
			await installCxDevAssistPluginInVsCode({ globalStorageUri: { fsPath: path.join(homeDir, "x") } as any }, "codex");
			expect(run.called).to.equal(false);
		});

		it("points to the guide when there is no Codex CLI, and offers to install Codex when it is missing", async () => {
			installExtensions(constants.codexChatExtensionId);
			const info = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
			await installCxDevAssistPluginInVsCode(undefined, "codex");
			expect((info.firstCall.args as any[])[0]).to.equal(selfHealingMessages.codexCliMissing);

			info.resetHistory();
			(mock.extensions.getExtension as sinon.SinonStub).restore();
			installExtensions();
			const execute = sandbox.stub(mock.commands, "executeCommand").resolves(undefined as any);
			info.resolves(selfHealingMessages.installCodexButton as any);
			await installCxDevAssistPluginInVsCode(undefined, "codex");
			expect((info.firstCall.args as any[])).to.deep.equal([assistantNotInstalledMessage("codex"), selfHealingMessages.installCodexButton]);
			expect(execute.calledWith("extension.open", constants.codexChatExtensionId)).to.equal(true);
		});

		it("installs for Codex alone when it is the only CLI there is", async () => {
			const run = ok();
			setCodexCliDeps({ find: () => "codex", run });
			sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
			sandbox.stub(mock.window, "withProgress").callsFake(((_o: unknown, task: () => Promise<unknown>) => task()) as any);
			await installCxDevAssistPluginInVsCode({ globalStorageUri: { fsPath: path.join(homeDir, "x") } as any });
			expect(run.called).to.equal(true);
		});

		it("links the Codex documentation", () => {
			expect(DOC_LINKS.codexPluginUrl).to.match(/^https:\/\//);
		});
	});
});
