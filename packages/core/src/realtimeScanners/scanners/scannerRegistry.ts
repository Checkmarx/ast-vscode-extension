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

  /**
   * Re-runs every enabled scanner on the open documents, e.g. after the severity threshold changed.
   */
  async rescanOpenDocuments(): Promise<void> {
    for (const command of this.scanners.values()) {
      const service = (command as unknown as { getScannerService?: () => IScannerService }).getScannerService?.();
      if (!service || !this.configManager.isScannerActive((service as unknown as { config: IScannerConfig }).config)) {
        continue;
      }
      for (const document of vscode.workspace.textDocuments) {
        if (!service.shouldScanFile(document)) {
          continue;
        }
        try {
          await service.scan(document, this.logs);
        } catch (error) {
          this.logs.warn(`Failed to rescan ${document.uri.fsPath} after the severity threshold changed.`);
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