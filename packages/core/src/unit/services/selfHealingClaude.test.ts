/* eslint-disable @typescript-eslint/no-explicit-any */
import "../mocks/vscode-mock";
import { mock, getRegisteredCommandCallback } from "../mocks/vscode-mock";
import { expect } from "chai";
import * as sinon from "sinon";
import * as path from "path";
import {
  assistantNotInstalledMessage,
  describeInstallLocations,
  findClaudeCli,
  getClaudeCodePluginInstallPath,
  getClaudeInstalledPluginsPath,
  getClaudeSettingsPath,
  getCopilotConfigPath,
  getCxDevAssistInstallLocations,
  getInstalledSelfHealingAssistants,
  getPluginDetectionWatchPaths,
  getPreferredSelfHealingAssistant,
  getSelfHealingAssistantChoice,
  installCxDevAssistPluginInVsCode,
  isCxDevAssistClaudePluginInstalled,
  isCxDevAssistPluginAvailable,
  onSelfHealingTurnedOn,
  parseSelfHealingInstallTarget,
  pluginNeededFor,
  installCommandsFor,
  installConfirmationDetail,
  installConfirmationTitle,
  joinNames,
  pluginInstalledTurnOnMessage,
  turnedOffWithoutPluginMessage,
  installCxDevAssistPluginWithConfirmation,
  registerSelfHealing,
  resetSelfHealingSessionState,
  selfHealingMessages,
  setClaudeCliDeps,
  setCodexCliDeps,
  setCopilotCliDeps,
} from "../../services/selfHealing";
import { commands } from "../../utils/common/commandBuilder";
import { constants } from "../../utils/common/constants";
import { DOC_LINKS } from "../../constants/documentation";
import { setExtensionConfig, resetExtensionConfig } from "../../config/extensionConfig";
import { setIdeOnboardingAuthenticated } from "../../services/ideOnboardingProperties";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fs: typeof import("fs") = require("fs");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const osAny: any = require("os");

const selfHealingInstallButton = "Install";

const COPILOT_PLUGIN = [{
  name: "cx-devassist",
  marketplace: "cx-devassist-marketplace",
  version: "1.0.3",
  enabled: true,
}];

describe("Checkmarx Self-Healing for Claude Code", () => {
  let sandbox: sinon.SinonSandbox;
  let homeDir: string;
  let originalHomedir: () => string;

  const writeFile = (filePath: string, text: string) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, text, "utf8");
  };

  /** Claude Code's own plugin list (format version 2) with an install folder that exists on disk. */
  const installClaudePlugin = (key = "cx-devassist@cx-devassist-marketplace", extra: Record<string, unknown> = {}) => {
    const installPath = path.join(homeDir, ".claude", "plugins", "cache", "cx-devassist-marketplace", "cx-devassist", "1.0.4");
    fs.mkdirSync(installPath, { recursive: true });
    writeFile(
      getClaudeInstalledPluginsPath(homeDir),
      JSON.stringify({ version: 2, plugins: { [key]: [{ scope: "user", installPath, version: "1.0.4" }], ...extra } })
    );
    return installPath;
  };

  /** Which assistants' VS Code extensions are installed. */
  const installExtensions = (...ids: string[]) =>
    sandbox.stub(mock.extensions, "getExtension").callsFake((id: string) => (ids.includes(id) ? ({ id } as any) : undefined));

  /** The "AI Assistant" dropdown value. */
  const stubDropdown = (value: string | undefined, selfHealingOn = false) =>
    sandbox.stub(mock.workspace, "getConfiguration").callsFake(() => ({
      get: (key: string, def?: unknown) => (key === constants.aiAssistantConfigKey ? value : key === constants.activateSelfHealing ? selfHealingOn : def),
    }) as any);

  /** Only the "Enable Self-Healing" checkbox is ticked; the dropdown is unset. */
  const stubSelfHealingOn = () =>
    sandbox.stub(mock.workspace, "getConfiguration").callsFake(() => ({
      get: (key: string, def?: unknown) => (key === constants.activateSelfHealing ? true : def),
    }) as any);

  const ok = (output = "") => sandbox.stub().resolves({ ok: true, output });
  const copilot = constants.copilotChatExtensionId;
  const claude = constants.claudeChatExtensionId;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    homeDir = fs.mkdtempSync(path.join(osAny.tmpdir(), "cx-self-heal-claude-"));
    originalHomedir = osAny.homedir;
    osAny.homedir = () => homeDir;
    resetSelfHealingSessionState();
    setIdeOnboardingAuthenticated(true);
    // Never run a real CLI from the tests
    setCopilotCliDeps({ find: () => undefined, run: () => Promise.resolve({ ok: false, output: "not in tests" }) });
    setClaudeCliDeps({ find: () => undefined, run: () => Promise.resolve({ ok: false, output: "not in tests" }) });
    setCodexCliDeps({ find: () => undefined, run: () => Promise.resolve({ ok: false, output: "not in tests" }) });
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
    osAny.homedir = originalHomedir;
    resetExtensionConfig();
    setIdeOnboardingAuthenticated(false);
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  describe("command argument", () => {
    it("accepts copilot, claude, codex and all, in any case, also as a command-link array", () => {
      expect(parseSelfHealingInstallTarget("copilot")).to.equal("copilot");
      expect(parseSelfHealingInstallTarget(" Claude ")).to.equal("claude");
      expect(parseSelfHealingInstallTarget("ALL")).to.equal("all");
      expect(parseSelfHealingInstallTarget(["claude"])).to.equal("claude");
    });

    it("ignores anything else", () => {
      for (const value of [undefined, null, "", "gemini", 3, {}, [], [3]]) {
        expect(parseSelfHealingInstallTarget(value), String(value)).to.equal(undefined);
      }
    });
  });

  describe("plugin detection", () => {
    it("detects cx-devassist in ~/.claude/plugins/installed_plugins.json", async () => {
      const installPath = installClaudePlugin();
      expect(getClaudeCodePluginInstallPath(homeDir)).to.equal(installPath);
      expect(isCxDevAssistClaudePluginInstalled(homeDir)).to.equal(true);
      expect(await getCxDevAssistInstallLocations({ homeDir }, "claude")).to.deep.equal([{ source: "claudeCode", path: installPath }]);
      expect(await isCxDevAssistPluginAvailable({ homeDir }, "claude")).to.equal(true);
    });

    it("keeps Copilot and Claude Code apart", async () => {
      installClaudePlugin();
      expect(await isCxDevAssistPluginAvailable({ homeDir }, "copilot")).to.equal(false);
      expect(await isCxDevAssistPluginAvailable({ homeDir })).to.equal(true);

      setCopilotCliDeps({ find: () => "copilot", run: ok(JSON.stringify(COPILOT_PLUGIN)) });
      const locations = await getCxDevAssistInstallLocations({ homeDir });
      expect(locations.map(location => location.source)).to.deep.equal(["copilotCli", "claudeCode"]);
      expect((await getCxDevAssistInstallLocations({ homeDir }, "copilot")).map(location => location.source)).to.deep.equal(["copilotCli"]);
      expect((await getCxDevAssistInstallLocations({ homeDir }, "claude")).map(location => location.source)).to.deep.equal(["claudeCode"]);
    });

    it("accepts any marketplace for the cx-devassist plugin", () => {
      installClaudePlugin("cx-devassist@acme-internal-marketplace");
      expect(isCxDevAssistClaudePluginInstalled(homeDir)).to.equal(true);
    });

    it("ignores other plugins", () => {
      installClaudePlugin("some-other-plugin@cx-devassist-marketplace");
      expect(isCxDevAssistClaudePluginInstalled(homeDir)).to.equal(false);
    });

    it("ignores an entry whose install folder is gone", () => {
      writeFile(
        getClaudeInstalledPluginsPath(homeDir),
        JSON.stringify({ version: 2, plugins: { "cx-devassist@cx-devassist-marketplace": [{ scope: "user", installPath: path.join(homeDir, "gone") }] } })
      );
      expect(isCxDevAssistClaudePluginInstalled(homeDir)).to.equal(false);
    });

    it("ignores a plugin switched off in ~/.claude/settings.json", () => {
      installClaudePlugin();
      writeFile(getClaudeSettingsPath(homeDir), '// user settings\n{ "enabledPlugins": { "cx-devassist@cx-devassist-marketplace": false, }, }');
      expect(isCxDevAssistClaudePluginInstalled(homeDir)).to.equal(false);
      writeFile(getClaudeSettingsPath(homeDir), JSON.stringify({ enabledPlugins: { "cx-devassist@cx-devassist-marketplace": true } }));
      expect(isCxDevAssistClaudePluginInstalled(homeDir)).to.equal(true);
    });

    it("returns false when the list is missing, not JSON or has an unexpected shape", () => {
      expect(isCxDevAssistClaudePluginInstalled(homeDir)).to.equal(false);
      for (const text of ["not json", "[]", "null", '{"plugins": []}', '{"plugins": "x"}', '{"version": 2}']) {
        writeFile(getClaudeInstalledPluginsPath(homeDir), text);
        expect(isCxDevAssistClaudePluginInstalled(homeDir), text).to.equal(false);
      }
    });

    it("accepts an entry that is not wrapped in an array", () => {
      const installPath = path.join(homeDir, "plugin-folder");
      fs.mkdirSync(installPath, { recursive: true });
      writeFile(
        getClaudeInstalledPluginsPath(homeDir),
        JSON.stringify({ plugins: { "cx-devassist@cx-devassist-marketplace": { installPath } } })
      );
      expect(getClaudeCodePluginInstallPath(homeDir)).to.equal(installPath);
    });

    it("describes the Claude Code location", () => {
      expect(describeInstallLocations([{ source: "claudeCode", path: "C:\\p" }])).to.equal("Claude Code (C:\\p)");
    });

    it("watches installed_plugins.json and settings.json", () => {
      const watched = getPluginDetectionWatchPaths();
      expect(watched).to.include(getClaudeInstalledPluginsPath(homeDir));
      expect(watched).to.include(getClaudeSettingsPath(homeDir));
      expect(watched).to.include(getCopilotConfigPath(homeDir));
    });
  });

  describe("assistants", () => {
    it("lists the installed assistant extensions, Copilot first", () => {
      expect(getInstalledSelfHealingAssistants()).to.deep.equal([]);
      installExtensions(claude);
      expect(getInstalledSelfHealingAssistants()).to.deep.equal(["claude"]);
      (mock.extensions.getExtension as sinon.SinonStub).restore();
      installExtensions(claude, copilot);
      expect(getInstalledSelfHealingAssistants()).to.deep.equal(["copilot", "claude"]);
    });

    it("reads the preferred assistant from the AI Assistant dropdown", () => {
      for (const [value, want] of [["Copilot", "copilot"], ["Claude", "claude"], ["Codex", "codex"], ["Gemini", undefined], ["", undefined], [undefined, undefined]] as const) {
        const stub = stubDropdown(value, true);
        expect(getPreferredSelfHealingAssistant(), String(value)).to.equal(want);
        stub.restore();
      }
    });

    it("flags a dropdown value other than Copilot, Claude or Codex as unsupported", () => {
      for (const [value, assistant, unsupported] of [
        ["Copilot", "copilot", false],
        ["Claude", "claude", false],
        ["Codex", "codex", false],
        ["Gemini", undefined, true],
        ["all", undefined, false],
        ["", undefined, false],
        [undefined, undefined, false],
      ] as const) {
        const stub = stubDropdown(value, true);
        expect(getSelfHealingAssistantChoice(), String(value)).to.deep.equal({ assistant, unsupported });
        stub.restore();
      }
    });

    it("reads the dropdown of the running extension (Developer Assist has its own section)", () => {
      setExtensionConfig({
        extensionId: "cx-dev-assist",
        commandPrefix: "cx-dev-assist",
        viewContainerPrefix: "ignite",
        displayName: "Checkmarx Developer Assist",
        extensionType: "cx-dev-assist",
      });
      const sections: string[] = [];
      sandbox.stub(mock.workspace, "getConfiguration").callsFake((section: string) => {
        sections.push(section);
        return { get: () => "Claude" } as any;
      });
      expect(getPreferredSelfHealingAssistant()).to.equal("claude");
      expect(sections).to.deep.equal([constants.getAiAssistantConfigSection()]);
      expect(constants.getAiAssistantConfigSection()).to.equal("checkmarxDeveloperAssist");
    });
  });

  describe("findClaudeCli", () => {
    const exe = process.platform === "win32" ? "claude.exe" : "claude";

    it("finds claude on PATH", () => {
      const bin = path.join(homeDir, "npm");
      writeFile(path.join(bin, exe), "");
      expect(findClaudeCli(bin, undefined)).to.equal(path.join(bin, exe));
    });

    it("finds the native binary the Claude Code extension ships", () => {
      const extension = path.join(homeDir, ".vscode", "extensions", "anthropic.claude-code-2.1.332-win32-x64");
      const native = path.join(extension, "resources", "native-binary");
      writeFile(path.join(native, exe), "");
      expect(findClaudeCli("", extension)).to.equal(path.join(native, exe));
    });

    it("prefers PATH over the extension's binary", () => {
      const bin = path.join(homeDir, "npm");
      const extension = path.join(homeDir, "ext");
      writeFile(path.join(bin, exe), "");
      writeFile(path.join(extension, "resources", "native-binary", exe), "");
      expect(findClaudeCli(bin, extension)).to.equal(path.join(bin, exe));
    });

    it("prefers claude.exe over claude.cmd on Windows", () => {
      const bin = path.join(homeDir, "npm");
      writeFile(path.join(bin, "claude.cmd"), "");
      writeFile(path.join(bin, "claude.exe"), "");
      expect(findClaudeCli(bin, undefined, "win32")).to.equal(path.join(bin, "claude.exe"));
    });

    it("returns undefined when there is no Claude Code CLI", () => {
      expect(findClaudeCli(path.join(homeDir, "empty"), path.join(homeDir, "ext"))).to.equal(undefined);
    });
  });

  describe("installCxDevAssistPluginInVsCode for Claude Code", () => {
    const addArgs = ["plugin", "marketplace", "add", "Checkmarx/cx-agentic-ai"];
    const installArgs = ["plugin", "install", "cx-devassist@cx-devassist-marketplace"];

    it("adds the marketplace and installs the plugin with the Claude Code CLI", async () => {
      const run = ok("Installed");
      setClaudeCliDeps({ find: () => "claude", run });
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode(undefined, "claude");
      expect(run.firstCall.args).to.deep.equal(["claude", addArgs]);
      expect(run.secondCall.args).to.deep.equal(["claude", installArgs]);
      expect(show.calledOnce).to.equal(true);
      expect((show.firstCall.args as any[])[0]).to.equal(selfHealingMessages.pluginInstalledClaude);
    });

    it("never touches the Copilot CLI when asked for Claude Code", async () => {
      const copilotRun = ok();
      setCopilotCliDeps({ find: () => "copilot", run: copilotRun });
      setClaudeCliDeps({ find: () => "claude", run: ok() });
      sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode(undefined, "claude");
      expect(copilotRun.called).to.equal(false);
    });

    it("still installs when the marketplace is already added", async () => {
      const run = sandbox.stub();
      run.onFirstCall().resolves({ ok: false, output: "marketplace already exists" });
      run.onSecondCall().resolves({ ok: true, output: "" });
      setClaudeCliDeps({ find: () => "claude", run });
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode(undefined, "claude");
      expect(run.calledTwice).to.equal(true);
      expect((show.firstCall.args as any[])[0]).to.equal(selfHealingMessages.pluginInstalledClaude);
    });

    it("says the plugin is already installed and runs nothing", async () => {
      installClaudePlugin();
      const run = ok();
      setClaudeCliDeps({ find: () => "claude", run });
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode(undefined, "claude");
      expect(run.called).to.equal(false);
      expect(show.calledOnce).to.equal(true);
      expect((show.firstCall.args as any[])[0]).to.include(selfHealingMessages.pluginAlreadyInstalled);
    });

    it("treats an 'already installed' answer from the CLI as success", async () => {
      setClaudeCliDeps({ find: () => "claude", run: () => Promise.resolve({ ok: false, output: "Plugin cx-devassist is already installed" }) });
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode(undefined, "claude");
      expect(show.calledOnce).to.equal(true);
      expect((show.firstCall.args as any[])[0]).to.include(selfHealingMessages.pluginAlreadyInstalled);
    });

    it("points to the installation guide when there is no Claude Code CLI", async () => {
      installExtensions(claude);
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(selfHealingMessages.installationGuideButton as any);
      const parse = sandbox.spy(mock.Uri, "parse");
      const openExternal = sandbox.stub(mock.env, "openExternal").resolves(true as any);
      await installCxDevAssistPluginInVsCode(undefined, "claude");
      expect(show.firstCall.args).to.deep.equal([selfHealingMessages.claudeCliMissing, selfHealingMessages.installationGuideButton]);
      expect(openExternal.calledOnce).to.equal(true);
      expect(parse.calledWith(DOC_LINKS.claudePluginUrl)).to.equal(true);
    });

    it("warns with the guide link when the install fails", async () => {
      setClaudeCliDeps({ find: () => "claude", run: () => Promise.resolve({ ok: false, output: "Access is denied.\nmore" }) });
      const warn = sandbox.stub(mock.window, "showWarningMessage").resolves(selfHealingMessages.installationGuideButton as any);
      const parse = sandbox.spy(mock.Uri, "parse");
      const openExternal = sandbox.stub(mock.env, "openExternal").resolves(true as any);
      await installCxDevAssistPluginInVsCode(undefined, "claude");
      expect(warn.firstCall.args).to.deep.equal([selfHealingMessages.installFailedGuideClaude, selfHealingMessages.installationGuideButton]);
      expect(openExternal.calledOnce).to.equal(true);
      expect(parse.calledWith(DOC_LINKS.claudePluginUrl)).to.equal(true);
    });

    it("offers to install Claude Code when it was asked for but is not installed and has no CLI", async () => {
      installExtensions(copilot);
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(selfHealingMessages.installClaudeButton as any);
      const execute = sandbox.stub(mock.commands, "executeCommand").resolves(undefined as any);
      await installCxDevAssistPluginInVsCode(undefined, "claude");
      expect(show.firstCall.args).to.deep.equal([assistantNotInstalledMessage("claude"), selfHealingMessages.installClaudeButton]);
      expect(execute.calledWith("extension.open", constants.claudeChatExtensionId)).to.equal(true);
    });

    it("installs with the Claude Code CLI even when the Claude Code extension is not detected", async () => {
      const run = ok();
      setClaudeCliDeps({ find: () => "claude", run });
      sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode(undefined, "claude");
      expect(run.calledTwice).to.equal(true);
    });
  });

  describe("installCxDevAssistPluginInVsCode picks the assistants", () => {
    it("installs only for the assistant the AI Assistant dropdown names, when it is installed", async () => {
      installExtensions(copilot, claude);
      stubDropdown("Claude");
      const copilotRun = ok();
      const claudeRun = ok();
      setCopilotCliDeps({ find: () => "copilot", run: copilotRun });
      setClaudeCliDeps({ find: () => "claude", run: claudeRun });
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode();
      expect(claudeRun.called).to.equal(true);
      expect(copilotRun.called).to.equal(false);
      expect((show.firstCall.args as any[])[0]).to.equal(selfHealingMessages.pluginInstalledClaude);
    });

    it("installs for every installed assistant when the dropdown names one that is not installed", async () => {
      installExtensions(copilot, claude);
      stubDropdown("Codex");
      const copilotRun = ok();
      const claudeRun = ok();
      setCopilotCliDeps({ find: () => "copilot", run: copilotRun });
      setClaudeCliDeps({ find: () => "claude", run: claudeRun });
      sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode();
      expect(copilotRun.called).to.equal(true);
      expect(claudeRun.called).to.equal(true);
    });

    it("installs for every installed assistant on 'all', whatever the dropdown says", async () => {
      installExtensions(copilot, claude);
      stubDropdown("Copilot");
      const copilotRun = ok();
      const claudeRun = ok();
      setCopilotCliDeps({ find: () => "copilot", run: copilotRun });
      setClaudeCliDeps({ find: () => "claude", run: claudeRun });
      sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode(undefined, "all");
      expect(copilotRun.called).to.equal(true);
      expect(claudeRun.called).to.equal(true);
    });

    it("shows one summary for several assistants", async () => {
      installExtensions(copilot, claude);
      setCopilotCliDeps({ find: () => "copilot", run: ok() });
      setClaudeCliDeps({ find: () => "claude", run: ok() });
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode();
      expect(show.calledOnce).to.equal(true);
      const message = (show.firstCall.args as any[])[0] as string;
      expect(message).to.include("GitHub Copilot: installed");
      expect(message).to.include("Claude Code: installed");
    });

    it("warns once, with the guide, when one of several assistants cannot be installed", async () => {
      installExtensions(copilot, claude);
      setCopilotCliDeps({ find: () => "copilot", run: ok() });
      setClaudeCliDeps({ find: () => undefined, run: ok() });
      sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      const warn = sandbox.stub(mock.window, "showWarningMessage").resolves(selfHealingMessages.installationGuideButton as any);
      const parse = sandbox.spy(mock.Uri, "parse");
      const openExternal = sandbox.stub(mock.env, "openExternal").resolves(true as any);
      await installCxDevAssistPluginInVsCode();
      expect(warn.calledOnce).to.equal(true);
      const message = (warn.firstCall.args as any[])[0] as string;
      expect(message).to.include("GitHub Copilot: installed");
      expect(message).to.include("Claude Code: CLI not available");
      expect(openExternal.calledOnce).to.equal(true);
      expect(parse.calledWith(DOC_LINKS.claudePluginUrl)).to.equal(true);
    });

    it("keeps the earlier behaviour with no assistant detected: the Copilot CLI", async () => {
      const copilotRun = ok();
      setCopilotCliDeps({ find: () => "copilot", run: copilotRun });
      const claudeRun = ok();
      setClaudeCliDeps({ find: () => "claude", run: claudeRun });
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode();
      expect(copilotRun.called).to.equal(true);
      expect(claudeRun.called).to.equal(false);
      expect((show.firstCall.args as any[])[0]).to.equal(selfHealingMessages.pluginInstalled);
    });

    it("uses the Claude Code CLI when it is the only CLI and no assistant is detected", async () => {
      const claudeRun = ok();
      setClaudeCliDeps({ find: () => "claude", run: claudeRun });
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined);
      await installCxDevAssistPluginInVsCode();
      expect(claudeRun.called).to.equal(true);
      expect((show.firstCall.args as any[])[0]).to.equal(selfHealingMessages.pluginInstalledClaude);
    });

    it("never throws", async () => {
      installExtensions(claude);
      setClaudeCliDeps({ find: () => { throw new Error("boom"); }, run: ok() });
      const errors: string[] = [];
      resetSelfHealingSessionState();
      const context: any = {
        subscriptions: [],
        globalState: { get: () => undefined, update: () => Promise.resolve() },
        secrets: { get: sandbox.stub().resolves("token"), onDidChange: sandbox.stub().returns({ dispose: () => undefined }) },
      };
      const logs: any = { info: sandbox.stub(), warn: sandbox.stub(), error: (m: string) => errors.push(m) };
      registerSelfHealing(context, logs);
      try {
        await installCxDevAssistPluginInVsCode(undefined, "claude");
        expect(errors.some(message => message.includes(selfHealingMessages.pluginInstallFailed))).to.equal(true);
      } finally {
        context.subscriptions.forEach((d: { dispose: () => void }) => d.dispose());
      }
    });
  });

  describe("the registered install command", () => {
    const makeContext = (): any => ({
      subscriptions: [],
      globalState: { get: () => undefined, update: () => Promise.resolve() },
      extension: { packageJSON: { version: "1.26.0" } },
      secrets: { get: sandbox.stub().resolves("token"), onDidChange: sandbox.stub().returns({ dispose: () => undefined }) },
    });
    const logs = (): any => ({ info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() });

    it("installs for the assistant passed by a settings link (a command-link argument)", async () => {
      const context = makeContext();
      registerSelfHealing(context, logs());
      try {
        const claudeRun = ok();
        const copilotRun = ok();
        setClaudeCliDeps({ find: () => "claude", run: claudeRun });
        setCopilotCliDeps({ find: () => "copilot", run: copilotRun });
        sandbox.stub(mock.window, "showInformationMessage").resolves("Install" as any);
        await getRegisteredCommandCallback(commands.installCxDevAssistPlugin)("claude");
        expect(claudeRun.called).to.equal(true);
        expect(copilotRun.called).to.equal(false);
      } finally {
        context.subscriptions.forEach((d: { dispose: () => void }) => d.dispose());
      }
    });

    it("ignores an unknown argument and falls back to the default choice", async () => {
      const context = makeContext();
      registerSelfHealing(context, logs());
      try {
        const copilotRun = ok();
        setCopilotCliDeps({ find: () => "copilot", run: copilotRun });
        sandbox.stub(mock.window, "showInformationMessage").resolves("Install" as any);
        await getRegisteredCommandCallback(commands.installCxDevAssistPlugin)("gemini");
        expect(copilotRun.called).to.equal(true);
      } finally {
        context.subscriptions.forEach((d: { dispose: () => void }) => d.dispose());
      }
    });
  });

  describe("turning Self-Healing on", () => {
    const context = (): any => ({ subscriptions: [], globalState: { get: () => undefined, update: () => Promise.resolve() } });
    const logs = (): any => ({ info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const copilotPluginInstalled = () =>
      setCopilotCliDeps({ find: () => "copilot", run: () => Promise.resolve({ ok: true, output: JSON.stringify(COPILOT_PLUGIN) }) });

    it("says everything is ready when every installed assistant has the plugin", async () => {
      stubSelfHealingOn();
      installExtensions(copilot, claude);
      copilotPluginInstalled();
      installClaudePlugin();
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
      await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
      expect(show.firstCall.args).to.deep.equal([selfHealingMessages.pluginReady]);
    });

    it("is ready for Claude Code alone when only Claude Code is installed and has the plugin", async () => {
      stubSelfHealingOn();
      installExtensions(claude);
      installClaudePlugin();
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
      await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
      expect(show.firstCall.args).to.deep.equal([selfHealingMessages.pluginReady]);
    });

    it("names only the assistant that is missing the plugin and installs just for it", async () => {
      installExtensions(copilot, claude);
      copilotPluginInstalled();
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(selfHealingMessages.installPluginButton as any);
      const execute = sandbox.stub(mock.commands, "executeCommand").resolves(undefined as any);
      await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
      await flush();
      expect(show.firstCall.args).to.deep.equal([
        pluginNeededFor(["claude"]),
        selfHealingMessages.installPluginButton,
        selfHealingMessages.installationGuideButton,
      ]);
      expect((show.firstCall.args as any[])[0]).to.include("Claude Code");
      expect((show.firstCall.args as any[])[0]).to.not.include("GitHub Copilot");
      expect(execute.calledWith(commands.installCxDevAssistPlugin, "claude")).to.equal(true);
    });

    it("names both and installs for all when both are missing the plugin", async () => {
      installExtensions(copilot, claude);
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(selfHealingMessages.installPluginButton as any);
      const execute = sandbox.stub(mock.commands, "executeCommand").resolves(undefined as any);
      await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
      await flush();
      expect((show.firstCall.args as any[])[0]).to.equal(pluginNeededFor(["copilot", "claude"]));
      expect(execute.calledWith(commands.installCxDevAssistPlugin, "all")).to.equal(true);
    });

    it("opens the Claude Code guide from the popup when only Claude Code is missing the plugin", async () => {
      installExtensions(claude);
      sandbox.stub(mock.window, "showInformationMessage").resolves(selfHealingMessages.installationGuideButton as any);
      const parse = sandbox.spy(mock.Uri, "parse");
      const openExternal = sandbox.stub(mock.env, "openExternal").resolves(true as any);
      await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
      await flush();
      expect(openExternal.calledOnce).to.equal(true);
      expect(parse.calledWith(DOC_LINKS.claudePluginUrl)).to.equal(true);
    });

    it("counts any plugin install when no assistant extension is detected, as before", async () => {
      stubSelfHealingOn();
      installClaudePlugin();
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
      await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
      expect(show.firstCall.args).to.deep.equal([selfHealingMessages.pluginReady]);
    });

    it("asks for the plugin generically, without naming an assistant, when none is detected", async () => {
      const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
      await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
      expect(show.firstCall.args).to.deep.equal([
        selfHealingMessages.pluginNeeded,
        selfHealingMessages.installPluginButton,
        selfHealingMessages.installationGuideButton,
      ]);
    });

    describe("install confirmation", () => {
      /** Dropdown and checkbox stub that also records checkbox updates. */
      const stubSettings = (assistant: string, selfHealingOn: boolean) => {
        const update = sandbox.stub().resolves(undefined);
        sandbox.stub(mock.workspace, "getConfiguration").callsFake(
          () =>
            ({
              get: (key: string, def?: unknown) =>
                key === constants.aiAssistantConfigKey ? assistant : key === constants.activateSelfHealing ? selfHealingOn : def,
              update,
            }) as any
        );
        return update;
      };

      it("names the assistant and the exact commands, then installs after Install", async () => {
        installExtensions(copilot, claude);
        const update = stubSettings("Claude", true);
        const claudeRun = ok();
        setClaudeCliDeps({ find: () => "claude", run: claudeRun });
        const show = sandbox.stub(mock.window, "showInformationMessage").resolves(selfHealingInstallButton as any);
        await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
        const [title, options, install, guide] = show.firstCall.args as any[];
        expect(title).to.equal("Install the Checkmarx Dev Assist Plugin for Claude Code?");
        expect(options.modal).to.equal(true);
        expect(options.detail).to.include("Claude Code is selected as your AI Assistant");
        expect(options.detail).to.include("claude plugin marketplace add Checkmarx/cx-agentic-ai");
        expect(options.detail).to.include("claude plugin install cx-devassist@cx-devassist-marketplace");
        expect([install, guide]).to.deep.equal(["Install", selfHealingMessages.installationGuideButton]);
        expect(claudeRun.called).to.equal(true);
        expect(update.called).to.equal(false);
      });

      it("turns Self-Healing off and says why when the user cancels", async () => {
        installExtensions(copilot, claude);
        const update = stubSettings("Claude", true);
        const claudeRun = ok();
        setClaudeCliDeps({ find: () => "claude", run: claudeRun });
        const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
        await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
        expect(claudeRun.called).to.equal(false);
        expect(update.calledWith(constants.activateSelfHealing, false)).to.equal(true);
        expect(show.secondCall.args).to.deep.equal([turnedOffWithoutPluginMessage(["claude"])]);
      });

      it("opens the installation guide and installs nothing when the guide button is chosen", async () => {
        installExtensions(claude);
        stubSettings("Claude", true);
        const claudeRun = ok();
        setClaudeCliDeps({ find: () => "claude", run: claudeRun });
        sandbox.stub(mock.window, "showInformationMessage").resolves(selfHealingMessages.installationGuideButton as any);
        const parse = sandbox.stub(mock.Uri, "parse").callsFake((value: string) => value as any);
        sandbox.stub(mock.env, "openExternal").resolves(true as any);
        expect(await installCxDevAssistPluginWithConfirmation(context(), "claude")).to.equal(false);
        expect(parse.calledWith(DOC_LINKS.claudePluginUrl)).to.equal(true);
        expect(claudeRun.called).to.equal(false);
      });

      it("does not ask when the plugin is already installed", async () => {
        installExtensions(claude);
        installClaudePlugin();
        stubSettings("Claude", false);
        const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
        expect(await installCxDevAssistPluginWithConfirmation(context(), "claude")).to.equal(true);
        expect(show.args.some((args: any[]) => typeof args[1] === "object" && args[1]?.modal)).to.equal(false);
      });

      it("offers to turn Self-Healing on when the plugin is installed and the checkbox is off", async () => {
        installExtensions(claude);
        installClaudePlugin();
        const update = stubSettings("Claude", false);
        const show = sandbox.stub(mock.window, "showInformationMessage").resolves(selfHealingMessages.enableSelfHealingButton as any);
        await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
        await flush();
        expect(show.firstCall.args).to.deep.equal([pluginInstalledTurnOnMessage(["claude"]), selfHealingMessages.enableSelfHealingButton]);
        expect(update.calledWith(constants.activateSelfHealing, true)).to.equal(true);
      });

      it("adds the Codex hook-trust reminder to the ready message and to the install details", async () => {
        expect(installConfirmationDetail(["codex"])).to.include("Settings -> Hooks");
        expect(installConfirmationDetail(["claude"])).to.not.include("Hooks");
      });

      it("describes one or several assistants and their commands", () => {
        expect(joinNames(["copilot"])).to.equal("GitHub Copilot");
        expect(joinNames(["copilot", "claude"])).to.equal("GitHub Copilot and Claude Code");
        expect(joinNames(["copilot", "claude", "codex"])).to.equal("GitHub Copilot, Claude Code and Codex");
        expect(installConfirmationTitle(["codex"])).to.equal("Install the Checkmarx Dev Assist Plugin for Codex?");
        expect(installConfirmationDetail(["copilot", "claude"])).to.include("are selected");
        expect(installCommandsFor("copilot")).to.deep.equal([
          "copilot plugin marketplace add https://github.com/Checkmarx/cx-agentic-ai",
          "copilot plugin install cx-devassist@cx-devassist-marketplace",
        ]);
        expect(installCommandsFor("codex")).to.deep.equal([
          "codex plugin marketplace add Checkmarx/cx-agentic-ai",
          "codex plugin add cx-devassist@cx-devassist-marketplace",
        ]);
      });
    });

    describe("with the AI Assistant dropdown", () => {
      it("checks only Copilot when the dropdown says Copilot, even though Claude Code is installed without the plugin", async () => {
        installExtensions(copilot, claude);
        copilotPluginInstalled();
        stubDropdown("Copilot", true);
        const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
        await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
        expect(show.firstCall.args).to.deep.equal([selfHealingMessages.pluginReady]);
      });

      it("checks only Claude Code when the dropdown says Claude, and installs just for it", async () => {
        installExtensions(copilot, claude);
        stubDropdown("Claude");
        const show = sandbox.stub(mock.window, "showInformationMessage").resolves(selfHealingMessages.installPluginButton as any);
        const execute = sandbox.stub(mock.commands, "executeCommand").resolves(undefined as any);
        await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
        await flush();
        expect((show.firstCall.args as any[])[0]).to.equal(pluginNeededFor(["claude"]));
        expect(execute.calledWith(commands.installCxDevAssistPlugin, "claude")).to.equal(true);
      });

      it("says the named assistant is not installed instead of checking another one", async () => {
        installExtensions(claude);
        stubDropdown("Copilot");
        const show = sandbox.stub(mock.window, "showInformationMessage").resolves(selfHealingMessages.installCopilotButton as any);
        const execute = sandbox.stub(mock.commands, "executeCommand").resolves(undefined as any);
        await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
        await flush();
        expect(show.firstCall.args).to.deep.equal([assistantNotInstalledMessage("copilot"), selfHealingMessages.installCopilotButton]);
        expect(execute.calledWith("extension.open", constants.copilotChatExtensionId)).to.equal(true);
      });

      it("asks to switch the assistant for an unsupported one (Gemini) and turns the checkbox off, without checking the plugin", async () => {
        installExtensions(copilot, claude);
        const update = sandbox.stub().resolves(undefined);
        sandbox.stub(mock.workspace, "getConfiguration").callsFake(
          () =>
            ({
              get: (key: string, def?: unknown) =>
                key === constants.aiAssistantConfigKey ? "Gemini" : key === constants.activateSelfHealing ? true : def,
              update,
            }) as any
        );
        const info = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
        const warn = sandbox.stub(mock.window, "showWarningMessage").resolves(undefined as any);
        await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
        expect(update.calledWith(constants.activateSelfHealing, false)).to.equal(true);
        expect(warn.firstCall.args).to.deep.equal([selfHealingMessages.unsupportedAssistant]);
        expect(selfHealingMessages.unsupportedAssistant).to.include("Switch the AI Assistant").and.to.include("to enable Self-Healing");
        expect(info.called).to.equal(false);
      });

      it("shows only the newest result when the check is started again before it finishes", async () => {
        installExtensions(claude);
        installClaudePlugin();
        stubDropdown("Claude");
        const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
        await Promise.all([
          onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code"),
          onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code"),
        ]);
        expect(show.callCount).to.equal(1);
      });

      it("shows the ready message when the dropdown is unset or names an installed assistant", async () => {
        installExtensions(claude);
        installClaudePlugin();
        for (const value of [undefined, "", "Claude"]) {
          const stub = stubDropdown(value, true);
          const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
          await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code");
          expect(show.firstCall.args, String(value)).to.deep.equal([selfHealingMessages.pluginReady]);
          show.restore();
          stub.restore();
        }
      });
    });

    describe("checking the box (checkPluginStatus = false)", () => {
      it("shows no plugin ready/missing message even when every installed assistant has the plugin", async () => {
        installExtensions(copilot, claude);
        copilotPluginInstalled();
        installClaudePlugin();
        const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
        await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code", false);
        expect(show.called).to.equal(false);
      });

      it("shows no plugin ready/missing message when the plugin is missing", async () => {
        installExtensions(copilot, claude);
        const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
        const execute = sandbox.stub(mock.commands, "executeCommand").resolves(undefined as any);
        await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code", false);
        await flush();
        expect(show.called).to.equal(false);
        expect(execute.called).to.equal(false);
      });

      it("shows no 'assistant not installed' message when the dropdown names one that isn't installed", async () => {
        installExtensions(claude);
        stubDropdown("Copilot");
        const show = sandbox.stub(mock.window, "showInformationMessage").resolves(undefined as any);
        await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code", false);
        expect(show.called).to.equal(false);
      });

      it("still warns and unchecks for an unsupported assistant", async () => {
        installExtensions(copilot, claude);
        const update = sandbox.stub().resolves(undefined);
        sandbox.stub(mock.workspace, "getConfiguration").callsFake(
          () =>
            ({
              get: (key: string, def?: unknown) =>
                key === constants.aiAssistantConfigKey ? "Gemini" : key === constants.activateSelfHealing ? true : def,
              update,
            }) as any
        );
        const warn = sandbox.stub(mock.window, "showWarningMessage").resolves(undefined as any);
        await onSelfHealingTurnedOn(context(), logs(), "Visual Studio Code", false);
        expect(update.calledWith(constants.activateSelfHealing, false)).to.equal(true);
        expect(warn.firstCall.args).to.deep.equal([selfHealingMessages.unsupportedAssistant]);
      });
    });
  });

  describe("messages", () => {
    it("name both assistants", () => {
      for (const text of [
        selfHealingMessages.installAssistant,
        selfHealingMessages.vsCodeOnly,
        selfHealingMessages.unsupportedEditor,
        selfHealingMessages.pluginNeeded,
        selfHealingMessages.selfHealingActive,
        selfHealingMessages.selfHealingOff,
      ]) {
        expect(text).to.include("Claude Code");
        expect(text).to.include("GitHub Copilot");
      }
    });

    it("names the assistants that still need the plugin", () => {
      expect(pluginNeededFor(["copilot"])).to.include("GitHub Copilot in VS Code");
      expect(pluginNeededFor(["claude"])).to.include("Claude Code in VS Code");
      expect(pluginNeededFor(["copilot", "claude"])).to.include("GitHub Copilot and Claude Code in VS Code");
    });
  });
});
