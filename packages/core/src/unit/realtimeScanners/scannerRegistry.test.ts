/* eslint-disable @typescript-eslint/no-explicit-any */
import "../mocks/vscode-mock";
import { expect } from "chai";
import * as sinon from "sinon";
import { ScannerRegistry } from "../../realtimeScanners/scanners/scannerRegistry";
import { ConfigurationManager } from "../../realtimeScanners/configuration/configurationManager";
import { constants } from "../../utils/common/constants";
import {
  setExtensionConfig,
  resetExtensionConfig,
} from "../../config/extensionConfig";

describe("ScannerRegistry", () => {
  let sandbox: sinon.SinonSandbox;
  let context: any;
  let logs: any;
  let configManager: ConfigurationManager;
  let registry: ScannerRegistry;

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
    registry = new ScannerRegistry(context, logs, configManager);
  });

  afterEach(() => {
    sandbox.restore();
    resetExtensionConfig();
  });

  it("should register all five built-in scanners", () => {
    expect(registry.getScanner(constants.ossRealtimeScannerEngineName)).to.exist;
    expect(registry.getScanner(constants.secretsScannerEngineName)).to.exist;
    expect(registry.getScanner(constants.ascaRealtimeScannerEngineName)).to.exist;
    expect(registry.getScanner(constants.containersRealtimeScannerEngineName)).to
      .exist;
    expect(registry.getScanner(constants.iacRealtimeScannerEngineName)).to.exist;
  });

  it("should return undefined for an unknown scanner id", () => {
    expect(registry.getScanner("does-not-exist")).to.be.undefined;
  });

  it("registerScanner should add a custom scanner", () => {
    const fake: any = { register: sandbox.stub(), dispose: sandbox.stub() };
    registry.registerScanner("custom", fake);
    expect(registry.getScanner("custom")).to.equal(fake);
  });

  it("activateAllScanners should call register on every scanner", async () => {
    const ids = [
      constants.ossRealtimeScannerEngineName,
      constants.secretsScannerEngineName,
      constants.ascaRealtimeScannerEngineName,
      constants.containersRealtimeScannerEngineName,
      constants.iacRealtimeScannerEngineName,
    ];
    const stubs = ids.map((id) =>
      sandbox.stub(registry.getScanner(id) as any, "register").resolves()
    );
    await registry.activateAllScanners();
    stubs.forEach((s) => expect(s.called).to.be.true);
  });

  it("deactivateAllScanners should call dispose on every scanner", async () => {
    const ids = [
      constants.ossRealtimeScannerEngineName,
      constants.secretsScannerEngineName,
      constants.ascaRealtimeScannerEngineName,
      constants.containersRealtimeScannerEngineName,
      constants.iacRealtimeScannerEngineName,
    ];
    const stubs = ids.map((id) =>
      sandbox.stub(registry.getScanner(id) as any, "dispose").resolves()
    );
    await registry.deactivateAllScanners();
    stubs.forEach((s) => expect(s.called).to.be.true);
  });

  it("clearAllScanners should call clearProblems on each scanner service", async () => {
    const ossScanner = registry.getScanner(
      constants.ossRealtimeScannerEngineName
    ) as any;
    const svc = ossScanner.getScannerService();
    const clearStub = sandbox.stub(svc, "clearProblems").resolves();
    await registry.clearAllScanners();
    expect(clearStub.called).to.be.true;
  });

  it("clearAllScanners should not throw if a scanner is missing", async () => {
    // Replace the internal map with one missing scanners to exercise the guard
    (registry as any).scanners = new Map();
    await registry.clearAllScanners();
  });

  describe("rescanOpenDocuments", () => {
    const vscodeMock = require("../mocks/vscode-mock");
    let originalTextDocuments: any;
    const doc: any = { uri: { fsPath: "/ws/a.ts", scheme: "file" } };

    beforeEach(() => {
      originalTextDocuments = (require("vscode") as any).workspace.textDocuments;
      (require("vscode") as any).workspace.textDocuments = [doc];
      void vscodeMock;
    });

    afterEach(() => {
      (require("vscode") as any).workspace.textDocuments = originalTextDocuments;
    });

    const serviceOf = (id: string) =>
      (registry.getScanner(id) as any).getScannerService();

    it("scans open documents with every enabled scanner, then every workspace manifest with OSS", async () => {
      sandbox.stub(configManager, "isScannerActive").returns(true);
      const ossCommand = registry.getScanner(constants.ossRealtimeScannerEngineName) as any;
      const manifestUri = { fsPath: "/ws/package.json", toString: () => "file:///ws/package.json" } as any;
      sandbox.stub(registry as any, "findManifestUris").resolves([manifestUri]);
      const manifestStub = sandbox.stub(ossCommand, "scanManifestFile").resolves();
      const ossScan = sandbox.stub(serviceOf(constants.ossRealtimeScannerEngineName), "scan").resolves();
      const scanStubs = [
        constants.secretsScannerEngineName,
        constants.ascaRealtimeScannerEngineName,
        constants.containersRealtimeScannerEngineName,
        constants.iacRealtimeScannerEngineName,
      ].map((id) => {
        const svc = serviceOf(id);
        sandbox.stub(svc, "shouldScanFile").returns(true);
        return sandbox.stub(svc, "scan").resolves();
      });

      await registry.rescanOpenDocuments();

      expect(manifestStub.calledOnceWith(manifestUri)).to.be.true;
      expect(ossScan.called).to.be.false;
      scanStubs.forEach((s) => expect(s.calledOnceWith(doc, logs)).to.be.true);
    });

    it("skips scanners that are not enabled", async () => {
      sandbox.stub(configManager, "isScannerActive").returns(false);
      const ossCommand = registry.getScanner(constants.ossRealtimeScannerEngineName) as any;
      sandbox.stub(registry as any, "findManifestUris").resolves([{ fsPath: "/ws/package.json", toString: () => "file:///ws/package.json" }]);
      const manifestStub = sandbox.stub(ossCommand, "scanManifestFile").resolves();
      const scanStub = sandbox.stub(serviceOf(constants.secretsScannerEngineName), "scan").resolves();

      await registry.rescanOpenDocuments();

      expect(manifestStub.called).to.be.false;
      expect(scanStub.called).to.be.false;
    });

    it("skips files a scanner does not want and keeps going when a scan fails", async () => {
      sandbox.stub(configManager, "isScannerActive").returns(true);
      const ossCommand = registry.getScanner(constants.ossRealtimeScannerEngineName) as any;
      sandbox.stub(registry as any, "findManifestUris").resolves([]);
      sandbox.stub(ossCommand, "scanManifestFile").resolves();
      const secrets = serviceOf(constants.secretsScannerEngineName);
      sandbox.stub(secrets, "shouldScanFile").returns(false);
      const secretsScan = sandbox.stub(secrets, "scan").resolves();
      const asca = serviceOf(constants.ascaRealtimeScannerEngineName);
      sandbox.stub(asca, "shouldScanFile").returns(true);
      sandbox.stub(asca, "scan").rejects(new Error("boom"));
      const iac = serviceOf(constants.iacRealtimeScannerEngineName);
      sandbox.stub(iac, "shouldScanFile").returns(true);
      const iacScan = sandbox.stub(iac, "scan").resolves();
      sandbox.stub(console, "error");

      await registry.rescanOpenDocuments();

      expect(secretsScan.called).to.be.false;
      expect(logs.warn.called).to.be.true;
      expect(iacScan.calledOnce).to.be.true;
    });
  });
});
