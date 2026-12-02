/* eslint-disable @typescript-eslint/no-explicit-any */
import "./mocks/vscode-mock";
import { expect } from "chai";
import * as sinon from "sinon";
import { mock } from "./mocks/vscode-mock";
import { IgnoredView } from "../views/ignoredView/ignoredView";
import { IgnoreFileManager, IgnoreEntry } from "../realtimeScanners/common/ignoreFileManager";
import { constants } from "../utils/common/constants";
import { setExtensionConfig, resetExtensionConfig } from "../config/extensionConfig";

describe("IgnoredView", () => {
  let sandbox: sinon.SinonSandbox;
  let ignoreManager: {
    setUiRefreshCallback: sinon.SinonStub;
    getIgnoredPackagesData: sinon.SinonStub;
    initialize: sinon.SinonStub;
    updateStatusBar: sinon.SinonStub;
  };
  let configListener: ((event: { affectsConfiguration: (key: string) => boolean }) => void) | undefined;

  const makeEntry = (overrides: Partial<IgnoreEntry> = {}): IgnoreEntry => ({
    files: [{ path: "package.json", active: true, line: 2 }],
    type: constants.ossRealtimeScannerEngineName,
    PackageName: "lodash",
    PackageVersion: "4.17.0",
    severity: "Critical",
    dateAdded: new Date().toISOString(),
    ...overrides,
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    setExtensionConfig({
      extensionId: "ast-results",
      commandPrefix: "ast-results",
      viewContainerPrefix: "ast",
      displayName: "Checkmarx",
      extensionType: "checkmarx",
    });

    ignoreManager = {
      setUiRefreshCallback: sandbox.stub(),
      getIgnoredPackagesData: sandbox.stub().returns({}),
      initialize: sandbox.stub(),
      updateStatusBar: sandbox.stub(),
    };
    sandbox.stub(IgnoreFileManager, "getInstance").returns(ignoreManager as any);

    sandbox.stub(mock.workspace, "getConfiguration").callsFake(() => ({ get: () => "High" }) as any);

    configListener = undefined;
    sandbox.stub(mock.workspace as any, "onDidChangeConfiguration").callsFake((listener: typeof configListener) => {
      configListener = listener;
      return { dispose: () => undefined };
    });
  });

  afterEach(() => {
    sandbox.restore();
    resetExtensionConfig();
  });

  const makeContext = () => ({ extensionUri: { fsPath: "/ext" }, extensionPath: "/ext" } as any);

  // startAutoRefresh schedules a real, uncancelled 24h setTimeout; stub it so tests don't leak timers.
  const showView = (view: IgnoredView): void => {
    sandbox.stub(view as any, "startAutoRefresh");
    view.show();
  };

  describe("severity threshold filtering", () => {
    it("only renders ignored packages at or above the threshold", () => {
      ignoreManager.getIgnoredPackagesData.returns({
        "npm:lodash:4.17.0": makeEntry({ PackageName: "lodash", severity: "Critical" }),
        "npm:minimist:0.0.8": makeEntry({ PackageName: "minimist", severity: "Low" }),
      });

      const view = new IgnoredView(makeContext());
      showView(view);

      const html = (view as any).panel.webview.html as string;
      expect(html).to.include("lodash");
      expect(html).to.not.include("minimist");
      expect(html).to.include("Ignored Vulnerabilities (1)");
    });

    it("always shows malicious entries regardless of the threshold", () => {
      ignoreManager.getIgnoredPackagesData.returns({
        "npm:evil:1.0.0": makeEntry({ PackageName: "evil", severity: "Malicious" }),
      });

      const view = new IgnoredView(makeContext());
      showView(view);

      const html = (view as any).panel.webview.html as string;
      expect(html).to.include("evil");
    });

    it("shows no entries, and the empty state, when everything is below the threshold", () => {
      ignoreManager.getIgnoredPackagesData.returns({
        "npm:minimist:0.0.8": makeEntry({ PackageName: "minimist", severity: "Low" }),
      });

      const view = new IgnoredView(makeContext());
      showView(view);

      const html = (view as any).panel.webview.html as string;
      expect(html).to.not.include("minimist");
      expect(html).to.include("No Ignored Vulnerabilities");
    });

    it("does not remove the entry from the underlying ignore data, only from what is rendered", () => {
      const data = {
        "npm:minimist:0.0.8": makeEntry({ PackageName: "minimist", severity: "Low" }),
      };
      ignoreManager.getIgnoredPackagesData.returns(data);

      const view = new IgnoredView(makeContext());
      showView(view);

      expect(ignoreManager.getIgnoredPackagesData()).to.equal(data);
      expect(Object.keys(data)).to.have.length(1);
    });
  });

  describe("refresh on severity threshold change", () => {
    it("re-renders the webview when the Severity Threshold setting changes", () => {
      ignoreManager.getIgnoredPackagesData.returns({
        "npm:lodash:4.17.0": makeEntry({ PackageName: "lodash", severity: "Critical" }),
      });

      const view = new IgnoredView(makeContext());
      showView(view);
      (view as any).panel.webview.html = "";

      expect(configListener).to.exist;
      configListener!({ affectsConfiguration: (key: string) => key === "Checkmarx.Severity Threshold" });

      expect((view as any).panel.webview.html).to.include("lodash");
    });

    it("ignores configuration changes unrelated to the severity threshold", () => {
      ignoreManager.getIgnoredPackagesData.returns({});

      const view = new IgnoredView(makeContext());
      showView(view);
      (view as any).panel.webview.html = "unchanged";

      configListener!({ affectsConfiguration: (key: string) => key === "Checkmarx.AI Assistant" });

      expect((view as any).panel.webview.html).to.equal("unchanged");
    });
  });

  describe("dispose", () => {
    it("does not throw when disposing without ever showing the panel", () => {
      const view = new IgnoredView(makeContext());
      expect(() => view.dispose()).to.not.throw();
    });

    it("disposes the panel and the severity threshold listener", () => {
      const view = new IgnoredView(makeContext());
      showView(view);
      const panelDispose = sandbox.spy((view as any).panel, "dispose");
      const listenerDispose = sandbox.spy((view as any).severityThresholdListener, "dispose");

      view.dispose();

      expect(panelDispose.calledOnce).to.be.true;
      expect(listenerDispose.calledOnce).to.be.true;
    });
  });
});
