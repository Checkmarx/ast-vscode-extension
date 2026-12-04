import * as vscode from "vscode";
import { Logs } from "../../models/logs";
import { IScannerCommand, IScannerConfig, IScannerService } from "../common/types";
import { ConfigurationManager } from "../configuration/configurationManager";
import { OssScannerCommand } from "./oss/ossScannerCommand";
import { SecretsScannerCommand } from "./secrets/secretsScannerCommand";
import { AscaScannerCommand } from "./asca/ascaScannerCommand";
import { ContainersScannerCommand } from "./containers/containersScannerCommand";
import { IacScannerCommand } from "./iac/iacScannerCommand";
import { constants } from "../../utils/common/constants";

export class ScannerRegistry {
  private scanners: Map<string, IScannerCommand> = new Map();
  private configManager: ConfigurationManager;
  private logs: Logs;

  constructor(
    context: vscode.ExtensionContext,
    logs: Logs,
    configManager: ConfigurationManager
  ) {
    this.configManager = configManager;
    this.logs = logs;

    // Register all scanners here
    this.registerScanner(constants.ossRealtimeScannerEngineName, new OssScannerCommand(context, logs, configManager));
    this.registerScanner(constants.secretsScannerEngineName, new SecretsScannerCommand(context, logs, configManager));
    this.registerScanner(constants.ascaRealtimeScannerEngineName, new AscaScannerCommand(context, logs, configManager));
    this.registerScanner(constants.containersRealtimeScannerEngineName, new ContainersScannerCommand(context, logs, configManager));
    this.registerScanner(constants.iacRealtimeScannerEngineName, new IacScannerCommand(context, logs, configManager));
  }

  registerScanner(id: string, scanner: IScannerCommand): void {
    this.scanners.set(id, scanner);
  }

  async activateAllScanners(): Promise<void> {
    for (const scanner of this.scanners.values()) {
      await scanner.register();
    }
  }

  private rescanGeneration = 0;

  private getServiceOf(command: IScannerCommand): (IScannerService & { clearAllScanState?: () => void }) | undefined {
    return (command as unknown as { getScannerService?: () => IScannerService & { clearAllScanState?: () => void } }).getScannerService?.();
  }

  private isActive(service: IScannerService | undefined): boolean {
    return service !== undefined && this.configManager.isScannerActive((service as unknown as { config: IScannerConfig }).config);
  }

  /** Clears every scanner's results and decorations; only used when the severity threshold changes. */
  public clearAllScanState(): void {
    for (const command of this.scanners.values()) {
      this.getServiceOf(command)?.clearAllScanState?.();
    }
  }

  private async findManifestUris(): Promise<vscode.Uri[]> {
    const unique = new Map<string, vscode.Uri>();
    for (const pattern of constants.supportedManifestFilePatterns) {
      for (const uri of await vscode.workspace.findFiles(pattern)) {
        unique.set(uri.toString(), uri);
      }
    }
    return [...unique.values()];
  }

  /**
   * Re-runs every enabled scanner after the severity threshold changed. Clears all results first, then scans in
   * priority order: the focused file, the other open files, then the OSS manifest files. A newer threshold change
   * stops the older run before it writes anything.
   */
  async rescanOpenDocuments(): Promise<void> {
    const generation = ++this.rescanGeneration;
    const isCurrent = () => generation === this.rescanGeneration;

    this.clearAllScanState();

    const documents: vscode.TextDocument[] = [];
    const seen = new Set<string>();
    for (const document of [vscode.window.activeTextEditor?.document, ...vscode.workspace.textDocuments]) {
      if (!document || seen.has(document.uri.toString())) {
        continue;
      }
      seen.add(document.uri.toString());
      documents.push(document);
    }

    for (const document of documents) {
      for (const [id, command] of this.scanners.entries()) {
        if (!isCurrent()) {
          return;
        }
        const service = this.getServiceOf(command);
        if (!service || !this.isActive(service) || !service.shouldScanFile(document)) {
          continue;
        }
        try {
          await service.scan(document, this.logs);
        } catch (error) {
          this.logs.warn("Failed to rescan " + document.uri.fsPath + " after the severity threshold changed.");
          console.error(error);
        }
      }
    }

    const ossCommand = this.scanners.get(constants.ossRealtimeScannerEngineName) as OssScannerCommand | undefined;
    if (ossCommand && this.isActive(this.getServiceOf(ossCommand))) {
      for (const uri of await this.findManifestUris()) {
        if (!isCurrent()) {
          return;
        }
        try {
          await ossCommand.scanManifestFile(uri);
        } catch (error) {
          this.logs.warn("Failed to rescan manifest file " + uri.fsPath + " after the severity threshold changed.");
          console.error(error);
        }
      }
    }
  }

  async deactivateAllScanners(): Promise<void> {
    for (const scanner of this.scanners.values()) {
      await scanner.dispose();
    }
  }

  getScanner(id: string): IScannerCommand | undefined {
    return this.scanners.get(id);
  }

  public async clearAllScanners(): Promise<void> {
    const scannerNames = [
      constants.ossRealtimeScannerEngineName,
      constants.secretsScannerEngineName,
      constants.ascaRealtimeScannerEngineName,
      constants.containersRealtimeScannerEngineName,
      constants.iacRealtimeScannerEngineName,
    ];

    for (const scannerName of scannerNames) {
      const command = this.getScanner(scannerName);
      if (command) {
        const scannerService = (command as any).getScannerService?.();
        if (scannerService?.clearProblems) {
          await scannerService.clearProblems();
        }
      }
    }
  }
}