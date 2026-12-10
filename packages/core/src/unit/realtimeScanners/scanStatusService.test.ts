import "../mocks/vscode-mock";
import { expect } from "chai";
import * as vscode from "vscode";
import { ScanStatusService } from "../../realtimeScanners/common/scanStatusService";
import { ScanStatusBar } from "../../realtimeScanners/common/scanStatusBar";

const uri = { toString: () => "file:///a/db.js", fsPath: "/a/db.js", scheme: "file" } as unknown as vscode.Uri;

describe("ScanStatusService", () => {
  let svc: ScanStatusService;
  beforeEach(() => {
    ScanStatusService.reset();
    svc = ScanStatusService.getInstance();
  });

  it("reports scanning then done with issue count", () => {
    svc.onScanStarted(uri, "Asca");
    expect(svc.getFileSummary(uri).scanning).to.equal(true);
    svc.onScanFinished(uri, "Asca", 2);
    const s = svc.getFileSummary(uri);
    expect(s.scanning).to.equal(false);
    expect(s.scanned).to.equal(true);
    expect(s.issueCount).to.equal(2);
  });

  it("stays scanning until all overlapping scans finish", () => {
    svc.onScanStarted(uri, "Asca");
    svc.onScanStarted(uri, "Asca");
    svc.onScanFinished(uri, "Asca", 1);
    expect(svc.getFileSummary(uri).scanning).to.equal(true);
    svc.onScanFinished(uri, "Asca", 3);
    expect(svc.getFileSummary(uri).scanning).to.equal(false);
    expect(svc.getFileSummary(uri).issueCount).to.equal(3);
  });

  it("dedupes repeated skips with the same reason", () => {
    expect(svc.onScanSkipped(uri, "Asca", ".ts files are not supported")).to.equal(true);
    expect(svc.onScanSkipped(uri, "Asca", ".ts files are not supported")).to.equal(false);
    expect(svc.onScanSkipped(uri, "Asca", "other")).to.equal(true);
    expect(svc.getFileSummary(uri).scanned).to.equal(false);
  });

  it("records failures and clears on demand", () => {
    svc.onScanStarted(uri, "Oss");
    svc.onScanFailed(uri, "Oss", "boom");
    expect(svc.getFileSummary(uri).scanners[0].state).to.equal("error");
    svc.clear(uri);
    expect(svc.getFileSummary(uri).scanners).to.have.length(0);
  });

  it("builds a per-scanner tooltip", () => {
    svc.onScanFinished(uri, "Secrets", 0);
    svc.onScanSkipped(uri, "Asca", ".ts files are not supported");
    const tip = ScanStatusBar.buildTooltip(svc.getFileSummary(uri));
    const text = (tip as unknown as { value: string }).value;
    expect(text).to.contain("Secrets");
    expect(text).to.contain("no issues");
    expect(text).to.contain("skipped - .ts files are not supported");
  });

  it("lists every scanner currently running across files", () => {
    const uri2 = { toString: () => "file:///a/b.py", fsPath: "/a/b.py", scheme: "file" } as unknown as vscode.Uri;
    svc.onScanStarted(uri, "Asca");
    svc.onScanStarted(uri, "Secrets");
    svc.onScanStarted(uri2, "Oss");
    svc.onScanFinished(uri, "Secrets", 0);
    const files = svc.getScanningFiles();
    expect(files).to.have.length(2);
    expect(files.find((f) => f.uri === uri)?.scanners).to.deep.equal(["ASCA"]);
    expect(files.find((f) => f.uri === uri2)?.scanners).to.deep.equal(["OSS"]);
  });
});
