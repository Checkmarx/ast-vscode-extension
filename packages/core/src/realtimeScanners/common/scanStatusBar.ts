import * as vscode from "vscode";
import * as path from "path";
import { ScanStatusService, FileScanSummary } from "./scanStatusService";

const MAX_FILE_NAME_LENGTH = 28;

/** Shortens long file names in the middle, keeping the extension visible. */
export function shortFileName(name: string, max: number = MAX_FILE_NAME_LENGTH): string {
  if (name.length <= max) {
    return name;
  }
  const ext = path.extname(name);
  const keepExt = ext.length > 0 && ext.length < 10 ? ext : "";
  const head = name.slice(0, Math.max(1, max - keepExt.length - 1));
  return `${head}…${keepExt}`;
}

/**
 * Status bar indicators for realtime scanners:
 *  - a progress item while the active file is being scanned
 *  - a result item (issues / no issues / not scanned) with a per-scanner tooltip
 * Non-intrusive by design: no pop-ups.
 */
export class ScanStatusBar implements vscode.Disposable {
  // Progress sits just left of the result, both on the right.
  private readonly progressItem: vscode.StatusBarItem;
  private readonly resultItem: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly status: ScanStatusService = ScanStatusService.getInstance(),
    private readonly resultClickCommand: string = "workbench.actions.view.problems"
  ) {
    // Priorities sit above VS Code's built-in right-side items (Ln/Col, Spaces,
    // UTF-8, ...) so nothing is placed between the two Checkmarx items.
    this.progressItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1001);
    this.resultItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1000);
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
    const progress = this.buildProgress();
    const doc = vscode.window.activeTextEditor?.document;
    const summary = doc && doc.uri.scheme === "file" ? this.status.getFileSummary(doc.uri) : undefined;
    // Never show a partial count while the active file is still being scanned.
    // No scanner status at all means every scanner is disabled: show nothing.
    const result =
      summary && summary.scanners.length > 0 && !summary.scanning ? this.buildResult(summary) : undefined;

    // Two separate items, both on the right and visible at the same time.
    // Default status bar colours only: no custom background.
    if (progress) {
      this.progressItem.text = progress.text;
      this.progressItem.tooltip = progress.tooltip;
      this.progressItem.show();
    } else {
      this.progressItem.hide();
    }

    if (result && summary && doc) {
      this.resultItem.text = result.text;
      this.resultItem.tooltip = ScanStatusBar.buildTooltip(summary, path.basename(doc.uri.fsPath));
      this.resultItem.command = this.resultClickCommand;
      this.resultItem.show();
    } else {
      this.resultItem.hide();
    }
  }

  /** Progress covers every file and scanner currently running, not just the active tab. */
  private buildProgress(): { text: string; tooltip: vscode.MarkdownString } | undefined {
    const files = this.status.getScanningFiles();
    if (files.length === 0) {
      return undefined;
    }
    const tooltip = new vscode.MarkdownString(undefined, true);
    tooltip.appendMarkdown("**Checkmarx scans in progress**\n\n");
    for (const f of files) {
      tooltip.appendMarkdown(`- ${shortFileName(path.basename(f.uri.fsPath))}: ${f.scanners.join(", ")}\n`);
    }
    // Keep the text short; details are in the tooltip.
    return {
      text: `$(sync~spin) Checkmarx: Scanning ${files.length} file${files.length === 1 ? "" : "s"}`,
      tooltip,
    };
  }

  private buildResult(summary: FileScanSummary): { text: string } {
    if (!summary.scanned) {
      return { text: "$(circle-slash) Checkmarx: Not scanned" };
    }
    if (summary.issueCount > 0) {
      const n = summary.issueCount;
      return { text: `$(shield) Checkmarx: ${n} issue${n === 1 ? "" : "s"} (Current file)` };
    }
    return { text: "$(check) Checkmarx: No issues (Current file)" };
  }

  static buildTooltip(summary: FileScanSummary, fileName?: string): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**Checkmarx scan results${fileName ? ` - ${shortFileName(fileName)}` : ""}**\n\n`);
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
