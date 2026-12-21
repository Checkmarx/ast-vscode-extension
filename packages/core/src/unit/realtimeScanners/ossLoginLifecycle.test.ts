/* eslint-disable @typescript-eslint/no-explicit-any */
import "../mocks/vscode-mock";
import { expect } from "chai";
import * as sinon from "sinon";
import * as vscode from "vscode";
import { AuthService } from "../../services/authService";
import * as cxModule from "../../cx";
import * as selfHealing from "../../services/selfHealing";
import { commands } from "../../utils/common/commandBuilder";
import { OssScannerCommand } from "../../realtimeScanners/scanners/oss/ossScannerCommand";
import { ConfigurationManager } from "../../realtimeScanners/configuration/configurationManager";
import { setExtensionConfig, resetExtensionConfig } from "../../config/extensionConfig";

describe("OSS login lifecycle (AST-181552)", () => {
  let sandbox: sinon.SinonSandbox;
  let context: any;
  let auth: AuthService;
  let command: OssScannerCommand;
  let scan: sinon.SinonStub;
  let active: sinon.SinonStub;
  let valid: sinon.SinonStub;
  const settle = () => new Promise(resolve => setImmediate(resolve));

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    setExtensionConfig({ extensionId: "ast-results", commandPrefix: "ast-results", viewContainerPrefix: "ast", displayName: "Checkmarx", extensionType: "checkmarx" });
    context = { subscriptions: [], secrets: { get: sandbox.stub().resolves("token"), store: sandbox.stub().resolves(), delete: sandbox.stub().resolves() }, globalState: { get: sandbox.stub(), update: sandbox.stub().resolves() } };
    (AuthService as any).instance = undefined;
    auth = AuthService.getInstance(context);
    valid = sandbox.stub().resolves(true);
    sandbox.stub(cxModule, "getCx").returns({ authValidate: valid, isScanEnabled: sandbox.stub().resolves(true), shareLogin: sandbox.stub().resolves(), removeLogin: sandbox.stub().resolves() } as any);
    sandbox.stub(selfHealing, "onSelfHealingLogout").resolves();
    sandbox.stub(vscode.commands, "executeCommand").callsFake(async (name: string) => {
      if (name === commands.clearRealtimeScanners) {
        await command.getScannerService().clearProblems();
      }
      return undefined;
    });
    const manager = new ConfigurationManager();
    active = sandbox.stub(manager, "isScannerActive").returns(true);
    const logs = { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() } as any;
    command = new OssScannerCommand(context, logs, manager);
    scan = sandbox.stub(command.getScannerService(), "scan").resolves();
    const uri = vscode.Uri.file("/project/package.json");
    sandbox.stub(vscode.workspace, "findFiles").callsFake(async pattern => pattern === "**/package.json" ? [uri] : []);
    sandbox.stub(vscode.workspace.fs, "readFile").resolves(Buffer.from('{"dependencies":{"lodash":"4.17.0"}}'));
    await command.register();
    await settle();
    expect(scan.callCount).to.equal(1);
  });

  afterEach(() => {
    context.subscriptions.forEach((subscription: vscode.Disposable) => subscription.dispose());
    sandbox.restore();
    (AuthService as any).instance = undefined;
    resetExtensionConfig();
  });

  for (const method of ["apiKey", "oauth"]) {
    it(`rescans an unchanged manifest after logout and ${method} re-login`, async () => {
      const onOpen = sandbox.spy(vscode.workspace, "onDidOpenTextDocument");
      const onChange = sandbox.spy(vscode.workspace, "onDidChangeTextDocument");
      for (let cycle = 0; cycle < 2; cycle++) {
        context.secrets.get.resolves(undefined);
        await auth.logout();
        context.secrets.get.resolves("replacement-token");
        const account = method === "oauth" ? { baseUri: "https://example.test", tenant: "test" } : undefined;
        await auth.saveToken(context, "replacement-token", account);
        await settle();
        expect(scan.callCount).to.equal(cycle + 2);
      }
      expect(onOpen.called).to.be.false;
      expect(onChange.called).to.be.false;
    });
  }

  it("does not rescan on routine token validation", async () => {
    await auth.validateAndUpdateState();
    await settle();
    expect(scan.callCount).to.equal(1);
  });

  it("does not rescan after failed login", async () => {
    valid.resolves(false);
    await auth.saveToken(context, "invalid-token");
    await settle();
    expect(scan.callCount).to.equal(1);
  });

  it("respects disabled OSS realtime scanning on login", async () => {
    active.returns(false);
    await auth.saveToken(context, "replacement-token");
    await settle();
    expect(scan.callCount).to.equal(1);
  });

  it("removes the login listener when the extension is disposed", async () => {
    context.subscriptions.forEach((subscription: vscode.Disposable) => subscription.dispose());
    await auth.saveToken(context, "replacement-token");
    await settle();
    expect(scan.callCount).to.equal(1);
  });

  it("creates AuthService from a context without subscriptions (integration harness)", () => {
    (AuthService as any).instance = undefined;
    const minimalContext: any = { secrets: context.secrets, globalState: context.globalState };
    expect(() => AuthService.getInstance(minimalContext)).to.not.throw();
  });
});
