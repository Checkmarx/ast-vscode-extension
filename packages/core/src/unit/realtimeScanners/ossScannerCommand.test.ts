/* eslint-disable @typescript-eslint/no-explicit-any */
import "../mocks/vscode-mock";
import { expect } from "chai";
import * as sinon from "sinon";
import * as vscode from "vscode";
import { OssScannerCommand } from "../../realtimeScanners/scanners/oss/ossScannerCommand";
import { OssScannerService } from "../../realtimeScanners/scanners/oss/ossScannerService";
import { ConfigurationManager } from "../../realtimeScanners/configuration/configurationManager";
import {
  setExtensionConfig,
  resetExtensionConfig,
} from "../../config/extensionConfig";

describe("OssScannerCommand", () => {
  let sandbox: sinon.SinonSandbox;
  let context: any;
  let logs: any;
  let configManager: ConfigurationManager;
  let cmd: OssScannerCommand;

  const makeDoc = (fsPath: string) =>
    ({ uri: { fsPath, scheme: "file", toString: () => fsPath } } as any);

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    setExtensionConfig({
      extensionId: "ast-results",
      commandPrefix: "ast-results",
      viewContainerPrefix: "ast",
      displayName: "Checkmarx",
      extensionType: "checkmarx",
    });
    context = { subscriptions: [] };
    logs = {
      info: sandbox.stub(),
      warn: sandbox.stub(),
      error: sandbox.stub(),
      debug: sandbox.stub(),
    };
    configManager = new ConfigurationManager();
    cmd = new OssScannerCommand(context, logs, configManager);
  });

  afterEach(() => {
    sandbox.restore();
    resetExtensionConfig();
  });

  it("should construct and expose its scanner service", () => {
    expect(cmd.getScannerService()).to.be.instanceOf(OssScannerService);
  });

  it("register (inactive) should clear problems without throwing", async () => {
    sandbox.stub(configManager, "isScannerActive").returns(false);
    await cmd.register();
    expect(logs.info.called).to.be.true;
  });

  it("register (active) should register a hover provider and listeners", async () => {
    sandbox.stub(configManager, "isScannerActive").returns(true);
    const hoverStub = sandbox
      .stub(vscode.languages, "registerHoverProvider")
      .returns({ dispose: () => {} } as any);
    await cmd.register();
    expect(hoverStub.called).to.be.true;
    expect(context.subscriptions.length).to.be.greaterThan(0);
  });

  it("getHover should return undefined when no hover data exists", async () => {
    sandbox.stub(configManager, "isScannerActive").returns(true);
    let provideHover: any;
    sandbox
      .stub(vscode.languages, "registerHoverProvider")
      .callsFake((_sel: any, prov: any) => {
        provideHover = prov.provideHover;
        return { dispose: () => {} } as any;
      });
    await cmd.register();
    const result = provideHover(makeDoc("/p/package.json"), { line: 0 });
    expect(result).to.be.undefined;
  });

  it("getHover should return a Hover for a vulnerable package with a diagnostic", async () => {
    sandbox.stub(configManager, "isScannerActive").returns(true);
    let provideHover: any;
    sandbox
      .stub(vscode.languages, "registerHoverProvider")
      .callsFake((_sel: any, prov: any) => {
        provideHover = prov.provideHover;
        return { dispose: () => {} } as any;
      });
    await cmd.register();

    const svc = cmd.getScannerService();
    const uri = { fsPath: "/p/package.json", scheme: "file", toString: () => "/p/package.json" } as any;
    svc.updateProblems<any>(
      [
        {
          packageManager: "npm",
          packageName: "lodash",
          version: "4.17.0",
          status: "Critical",
          filepath: "/p/package.json",
          locations: [{ line: 2, startIndex: 0, endIndex: 10 }],
          vulnerabilities: [
            { cve: "CVE-1", description: "d", severity: "Critical" },
            { cve: "CVE-2", description: "d", severity: "High" },
          ],
        },
      ],
      uri
    );

    const hover = provideHover(makeDoc("/p/package.json"), { line: 2 });
    expect(hover).to.exist;
    expect(hover.contents.value).to.include("lodash");
  });

  it("getHover should render the malicious branch", async () => {
    sandbox.stub(configManager, "isScannerActive").returns(true);
    let provideHover: any;
    sandbox
      .stub(vscode.languages, "registerHoverProvider")
      .callsFake((_sel: any, prov: any) => {
        provideHover = prov.provideHover;
        return { dispose: () => {} } as any;
      });
    await cmd.register();

    const svc = cmd.getScannerService();
    const uri = { fsPath: "/p/package.json", scheme: "file", toString: () => "/p/package.json" } as any;
    svc.updateProblems<any>(
      [
        {
          packageManager: "npm",
          packageName: "evil",
          version: "1.0.0",
          status: "Malicious",
          filepath: "/p/package.json",
          locations: [{ line: 3, startIndex: 0, endIndex: 4 }],
          vulnerabilities: [],
        },
      ],
      uri
    );

    const hover = provideHover(makeDoc("/p/package.json"), { line: 3 });
    expect(hover).to.exist;
    expect(hover.contents.value).to.include("evil");
  });

  it("dispose should not throw", async () => {
    sandbox.stub(configManager, "isScannerActive").returns(true);
    sandbox
      .stub(vscode.languages, "registerHoverProvider")
      .returns({ dispose: () => {} } as any);
    await cmd.register();
    await cmd.dispose();
  });

  it("dispose should not throw when never registered", async () => {
    await cmd.dispose();
  });

  describe("workspace scan coalescing", () => {
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    let isActive: sinon.SinonStub;

    beforeEach(() => {
      isActive = sandbox.stub(configManager, "isScannerActive").returns(true);
    });

    /** Stubs the workspace scan with passes that stay running until released (or rejected). */
    const controllableScan = () => {
      const passes: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
      const stub = sandbox
        .stub(cmd as any, "scanAllManifestFilesInWorkspace")
        .callsFake(
          () => new Promise<void>((resolve, reject) => passes.push({ resolve, reject }))
        );
      return { stub, passes };
    };

    it("runs a single follow-up pass for triggers that overlap a running scan", async () => {
      let active = 0;
      let maxActive = 0;
      const releases: Array<() => void> = [];
      const scanAll = sandbox
        .stub(cmd as any, "scanAllManifestFilesInWorkspace")
        .callsFake(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise<void>((resolve) => releases.push(resolve));
          active--;
        });

      (cmd as any).startWorkspaceScan(); // startup scan
      (cmd as any).startWorkspaceScan(); // login during startup scan
      (cmd as any).startWorkspaceScan(); // second login, coalesced with the first
      expect(scanAll.callCount).to.equal(1);

      releases.shift()!();
      await settle();
      expect(scanAll.callCount).to.equal(2);

      releases.shift()!();
      await settle();
      expect(scanAll.callCount).to.equal(2);
      expect(maxActive).to.equal(1);
      expect((cmd as any).workspaceScan).to.be.undefined;
    });

    it("starts a fresh scan once the previous one has finished", async () => {
      const scanAll = sandbox
        .stub(cmd as any, "scanAllManifestFilesInWorkspace")
        .resolves();
      (cmd as any).startWorkspaceScan();
      await settle();
      (cmd as any).startWorkspaceScan();
      await settle();
      expect(scanAll.callCount).to.equal(2);
    });

    it("logs a readable message when a non-Error value is thrown", async () => {
      sandbox
        .stub(cmd as any, "scanAllManifestFilesInWorkspace")
        .callsFake(() => Promise.reject("findFiles failed"));
      (cmd as any).startWorkspaceScan();
      await settle();
      expect(logs.error.calledOnce).to.be.true;
      expect(logs.error.firstCall.args[0]).to.contain("findFiles failed");
      expect((cmd as any).workspaceScan).to.be.undefined;
    });

    it("runs the queued login pass when the active scan rejects", async () => {
      const { stub, passes } = controllableScan();
      (cmd as any).startWorkspaceScan(); // startup scan
      (cmd as any).startWorkspaceScan(); // login while it is running

      passes[0].reject(new Error("findFiles failed"));
      await settle();
      expect(logs.error.calledOnce).to.be.true;
      expect(logs.error.firstCall.args[0]).to.contain("findFiles failed");
      expect(stub.callCount).to.equal(2);

      passes[1].resolve();
      await settle();
      expect(stub.callCount).to.equal(2);
      expect((cmd as any).workspaceScan).to.be.undefined;
    });

    it("does not retry a failed scan when nothing else requested one", async () => {
      const { stub, passes } = controllableScan();
      (cmd as any).startWorkspaceScan();
      passes[0].reject(new Error("boom"));
      await settle();
      await settle();
      expect(stub.callCount).to.equal(1);
      expect(logs.error.calledOnce).to.be.true;
      expect((cmd as any).workspaceScan).to.be.undefined;
    });

    it("skips the queued pass when OSS Realtime is disabled mid-scan", async () => {
      const { stub, passes } = controllableScan();
      (cmd as any).startWorkspaceScan();
      (cmd as any).startWorkspaceScan();
      isActive.returns(false);

      passes[0].resolve();
      await settle();
      expect(stub.callCount).to.equal(1);
      expect((cmd as any).workspaceScan).to.be.undefined;
      expect((cmd as any).workspaceScanPending).to.be.false;
    });

    it("drops the queued pass when the scanner is disposed mid-scan", async () => {
      const { stub, passes } = controllableScan();
      (cmd as any).startWorkspaceScan();
      (cmd as any).startWorkspaceScan();
      await cmd.dispose();

      passes[0].resolve();
      await settle();
      expect(stub.callCount).to.equal(1);
      expect((cmd as any).workspaceScan).to.be.undefined;
    });

    it("runs a fresh scan after a failure", async () => {
      const { stub, passes } = controllableScan();
      (cmd as any).startWorkspaceScan();
      passes[0].reject("not an Error");
      await settle();
      expect(logs.error.firstCall.args[0]).to.contain("not an Error");

      (cmd as any).startWorkspaceScan();
      expect(stub.callCount).to.equal(2);
      passes[1].resolve();
      await settle();
      expect((cmd as any).workspaceScan).to.be.undefined;
    });

    it("runs a fresh scan after being disabled and re-enabled", async () => {
      const { stub, passes } = controllableScan();
      (cmd as any).startWorkspaceScan();
      (cmd as any).startWorkspaceScan();
      isActive.returns(false);
      passes[0].resolve();
      await settle();
      expect(stub.callCount).to.equal(1);

      isActive.returns(true);
      (cmd as any).startWorkspaceScan();
      expect(stub.callCount).to.equal(2);
      passes[1].resolve();
      await settle();
      expect((cmd as any).workspaceScan).to.be.undefined;
    });

    it("re-enabling while a stale pass is still running queues exactly one more pass", async () => {
      const { stub, passes } = controllableScan();
      (cmd as any).startWorkspaceScan();
      (cmd as any).startWorkspaceScan();
      await cmd.dispose(); // disabled: queue dropped, pass 1 still in flight
      (cmd as any).startWorkspaceScan(); // re-enabled before pass 1 finishes

      passes[0].resolve();
      await settle();
      expect(stub.callCount).to.equal(2);
      passes[1].resolve();
      await settle();
      expect(stub.callCount).to.equal(2);
      expect((cmd as any).workspaceScan).to.be.undefined;
    });
  });
});
