import * as vscode from "vscode";

export type ScanState = "scanning" | "done" | "skipped" | "error";

export interface ScannerStatus {
  state: ScanState;
  issueCount?: number;
  reason?: string;
  /** Number of scans currently in flight for this file/engine. */
  inFlight: number;
  /** Last skip reason logged, used to avoid repeating log lines. */
  lastSkipReason?: string;
}

export interface FileScanSummary {
  scanning: boolean;
  /** Total issues from scanners that completed. */
  issueCount: number;
  /** True when at least one scanner completed successfully. */
  scanned: boolean;
  scanners: Array<{ engine: string } & ScannerStatus>;
}

const ENGINE_DISPLAY_NAMES: Record<string, string> = {
  Asca: "ASCA",
  Oss: "OSS",
};

/** User-facing scanner name (engine names are internal identifiers). */
export function displayEngineName(engine: string): string {
  return ENGINE_DISPLAY_NAMES[engine] ?? engine;
}

export interface ScanningFile {
  uri: vscode.Uri;
  /** Display names of scanners currently running on the file. */
  scanners: string[];
}

/**
 * Tracks realtime scan state per file and per scanner so the UI (status bar)
 * and the Output channel can report what ran, what was skipped and why.
 */
export class ScanStatusService {
  private static instance: ScanStatusService | undefined;

  private readonly statuses = new Map<string, Map<string, ScannerStatus>>();
  private readonly uris = new Map<string, vscode.Uri>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.emitter.event;

  static getInstance(): ScanStatusService {
    if (!ScanStatusService.instance) {
      ScanStatusService.instance = new ScanStatusService();
    }
    return ScanStatusService.instance;
  }

  /** Test helper. */
  static reset(): void {
    ScanStatusService.instance = undefined;
  }

  private entry(uri: vscode.Uri, engine: string): ScannerStatus {
    const key = uri.toString();
    let perFile = this.statuses.get(key);
    this.uris.set(key, uri);
    if (!perFile) {
      perFile = new Map();
      this.statuses.set(key, perFile);
    }
    let status = perFile.get(engine);
    if (!status) {
      status = { state: "skipped", inFlight: 0 };
      perFile.set(engine, status);
    }
    return status;
  }

  onScanStarted(uri: vscode.Uri, engine: string): void {
    const s = this.entry(uri, engine);
    s.inFlight++;
    s.state = "scanning";
    this.emitter.fire(uri);
  }

  onScanFinished(uri: vscode.Uri, engine: string, issueCount: number): void {
    const s = this.entry(uri, engine);
    s.inFlight = Math.max(0, s.inFlight - 1);
    if (s.inFlight === 0) {
      s.state = "done";
      s.issueCount = issueCount;
      s.reason = undefined;
    }
    this.emitter.fire(uri);
  }

  onScanFailed(uri: vscode.Uri, engine: string, reason: string): void {
    const s = this.entry(uri, engine);
    s.inFlight = Math.max(0, s.inFlight - 1);
    if (s.inFlight === 0) {
      s.state = "error";
      s.reason = reason;
    }
    this.emitter.fire(uri);
  }

  /**
   * Records a skip. Returns true when the skip is new (state or reason changed),
   * so callers can avoid repeating the same log line on every keystroke.
   */
  onScanSkipped(uri: vscode.Uri, engine: string, reason: string): boolean {
    const s = this.entry(uri, engine);
    if (s.inFlight > 0) {
      return false;
    }
    const changed = s.state !== "skipped" || s.reason !== reason;
    s.state = "skipped";
    s.reason = reason;
    s.issueCount = undefined;
    if (changed) {
      this.emitter.fire(uri);
    }
    return changed;
  }

  /**
   * Ends a pending scan that turned out not to run (e.g. not signed in).
   * Returns true when the skip reason is new, so the caller logs it once.
   */
  onScanAborted(uri: vscode.Uri, engine: string, reason: string): boolean {
    const s = this.entry(uri, engine);
    s.inFlight = Math.max(0, s.inFlight - 1);
    const changed = s.lastSkipReason !== reason;
    s.lastSkipReason = reason;
    if (s.inFlight === 0) {
      s.state = "skipped";
      s.reason = reason;
      s.issueCount = undefined;
    }
    this.emitter.fire(uri);
    return changed;
  }

  /** Removes one scanner's status from every file (used when a scanner is disabled). */
  clearEngine(engine: string): void {
    let changed: vscode.Uri | undefined;
    for (const [key, perFile] of this.statuses) {
      if (perFile.delete(engine)) {
        changed = this.uris.get(key) ?? changed;
      }
    }
    if (changed) {
      this.emitter.fire(changed);
    }
  }

  /** Forget the last skip reason so a later skip is logged again. */
  clearSkipReason(uri: vscode.Uri, engine: string): void {
    this.entry(uri, engine).lastSkipReason = undefined;
  }

  clear(uri: vscode.Uri): void {
    this.uris.delete(uri.toString());
    if (this.statuses.delete(uri.toString())) {
      this.emitter.fire(uri);
    }
  }

  /** Every file with at least one scanner currently running, across all open files. */
  getScanningFiles(): ScanningFile[] {
    const result: ScanningFile[] = [];
    for (const [key, perFile] of this.statuses) {
      const running = Array.from(perFile.entries())
        .filter(([, s]) => s.state === "scanning")
        .map(([engine]) => displayEngineName(engine));
      const uri = this.uris.get(key);
      if (running.length > 0 && uri) {
        result.push({ uri, scanners: running });
      }
    }
    return result;
  }

  getFileSummary(uri: vscode.Uri): FileScanSummary {
    const perFile = this.statuses.get(uri.toString());
    const scanners = perFile
      ? Array.from(perFile.entries()).map(([engine, s]) => ({ engine: displayEngineName(engine), ...s }))
      : [];
    return {
      scanning: scanners.some((s) => s.state === "scanning"),
      issueCount: scanners.reduce(
        (n, s) => n + (s.state === "done" ? s.issueCount ?? 0 : 0),
        0
      ),
      scanned: scanners.some((s) => s.state === "done"),
      scanners,
    };
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
