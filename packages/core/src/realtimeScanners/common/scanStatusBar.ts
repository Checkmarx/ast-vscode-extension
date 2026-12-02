import * as vscode from "vscode";
import * as path from "path";
import { ScanStatusService, FileScanSummary } from "./scanStatusService";

/**
 * Status bar indicators for realtime scanners:
 *  - a progress item while the active file is being scanned
 *  - a result item (issues / no issues / not scanned) with a per-scanner tooltip
 * Non-intrusive by design: no pop-ups.
 */
export class ScanStatusBar implements vscode.Disposable {
  private readonly progressItem: vscode.StatusBarItem;
  private readonly resultItem: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly status: ScanStatusService = ScanStatusService.getInstance(),
    private readonly resultClickCommand: string = "workbench.actions.view.problems"
  ) {
    this.progressItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
    this.resultItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.progressItem.name = "Checkmarx Scan Progress";
    this.resultItem.name = "Checkmarx Scan Result";
    this.disposables.push(
      this.progressItem,
      this.resultItem,
      this.status.onDidChange(() => this.refresh()),
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh())
    );
    this.refresh();
  }

  refresh(): void {
    this.updateProgress();

    const doc = vscode.window.activeTextEditor?.document;
    if (!doc || doc.uri.scheme !== "file") {
      this.resultItem.hide();
      return;
    }
    this.updateResult(this.status.getFileSummary(doc.uri));
  }

  /** Progress covers every file and scanner currently running, not just the active tab. */
  private updateProgress(): void {
    const files = this.status.getScanningFiles();
    if (files.length === 0) {
      this.progressItem.hide();
      return;
    }
    if (files.length === 1) {
      const f = files[0];
      this.progressItem.text = `$(sync~spin) Checkmarx: Scanning ${path.basename(f.uri.fsPath)} (${f.scanners.join(", ")})`;
    } else {
      this.progressItem.text = `$(sync~spin) Checkmarx: Scanning ${files.length} files`;
    }
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown("**Checkmarx scans in progress**\n\n");
    for (const f of files) {
      md.appendMarkdown(`- ${path.basename(f.uri.fsPath)}: ${f.scanners.join(", ")}\n`);
    }
    this.progressItem.tooltip = md;
    this.progressItem.show();
  }

  private updateResult(summary: FileScanSummary): void {
    // Hide while the active file is scanning so a partial count is never shown.
    if (summary.scanning) {
      this.resultItem.hide();
      return;
    }
    if (!summary.scanned) {
      this.resultItem.text = "$(circle-slash) Checkmarx: Not scanned";
      this.resultItem.backgroundColor = undefined;
    } else if (summary.issueCount > 0) {
      const n = summary.issueCount;
      this.resultItem.text = `$(shield) Checkmarx: ${n} issue${n === 1 ? "" : "s"}`;
      this.resultItem.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    } else {
      this.resultItem.text = "$(check) Checkmarx: No issues";
      this.resultItem.backgroundColor = undefined;
    }
    this.resultItem.tooltip = ScanStatusBar.buildTooltip(summary);
    this.resultItem.command = this.resultClickCommand;
    this.resultItem.show();
  }

  static buildTooltip(summary: FileScanSummary): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown("**Checkmarx scan results**\n\n");
    if (summary.scanners.length === 0) {
      md.appendMarkdown("_No scanner has processed this file._");
      return md;
    }
    for (const s of summary.scanners) {
      let detail: string;
      switch (s.state) {
        case "scanning":
          detail = "scanning...";
          break;
        case "done":
          detail = s.issueCount ? `${s.issueCount} issue${s.issueCount === 1 ? "" : "s"}` : "no issues";
          break;
        case "error":
          detail = `failed${s.reason ? ` - ${s.reason}` : ""}`;
          break;
        default:
          detail = `skipped${s.reason ? ` - ${s.reason}` : ""}`;
      }
      md.appendMarkdown(`- **${s.engine}**: ${detail}\n`);
    }
    return md;
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
  }
}

/**
 * Creates the scan status bar and wires its lifecycle. Uses only stable VS Code
 * APIs, so it behaves the same in VS Code forks (Cursor, Windsurf, Kiro, ...).
 */
export function registerScanStatusBar(context: vscode.ExtensionContext): ScanStatusBar {
  const bar = new ScanStatusBar();
  context.subscriptions.push(
    bar,
    vscode.workspace.onDidCloseTextDocument((doc) =>
      ScanStatusService.getInstance().clear(doc.uri)
    )
  );
  return bar;
}
