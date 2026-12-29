import * as vscode from "vscode";
import { Logs } from "../models/logs";
import { commands } from "../utils/common/commandBuilder";
import { constants, Platform } from "../utils/common/constants";
import { spawn, ChildProcess } from "child_process";
import {
    isIDE,
    isSecretsHoverData,
    getWorkspaceFolder,
    getInitializedIgnoreManager,
    findAndIgnoreMatchingPackages,
    rescanFiles,
    isContainersHoverData,
    isAscaHoverData,
    isIacHoverData,
    findAndIgnoreMatchingContainersInWorkspace,
    rescanContainerFiles
} from "../utils/utils";
import { HoverData, SecretsHoverData, AscaHoverData, ContainersHoverData, IacHoverData } from "../realtimeScanners/common/types";
import {
    SCA_EXPLANATION_PROMPT,
    SCA_REMEDIATION_PROMPT,
    SECRET_REMEDIATION_PROMPT,
    SECRETS_EXPLANATION_PROMPT,
    ASCA_REMEDIATION_PROMPT,
    ASCA_EXPLANATION_PROMPT,
    CONTAINERS_REMEDIATION_PROMPT,
    CONTAINERS_EXPLANATION_PROMPT,
    IAC_REMEDIATION_PROMPT,
    IAC_EXPLANATION_PROMPT
} from "../realtimeScanners/scanners/prompts";
import { IgnoreFileManager } from "../realtimeScanners/common/ignoreFileManager";
import { OssScannerService } from "../realtimeScanners/scanners/oss/ossScannerService";
import { SecretsScannerService } from "../realtimeScanners/scanners/secrets/secretsScannerService";
import { IacScannerService } from "../realtimeScanners/scanners/iac/iacScannerService";
import { AscaScannerService } from "../realtimeScanners/scanners/asca/ascaScannerService";
import { ContainersScannerService } from '../realtimeScanners/scanners/containers/containersScannerService';
import { getIdeInfo, getIdeKind } from "../utils/ideInfo";
import { AI_PROVIDER_CLAUDE, AI_PROVIDER_CODEX, TELEMETRY_CLICK_SUB_TYPE, toAiProviderName } from "../models/telemetryEvent";
import { emitHoverClickEvent, emitRemediationEvent } from "./hoverItemTelemetry";

// Fixed waits for the Antigravity chat UI (no readiness signal is exposed for its hidden commands)
const ANTIGRAVITY_NEW_CHAT_MOUNT_DELAY_MS = 1500;
const ANTIGRAVITY_ADD_CONTEXT_SETTLE_DELAY_MS = 500;

// Internal delivery failures that must be logged without customer-facing notifications.
class ChatDeliveryBlockedError extends Error {}

export class CopilotChatCommand {
    context: vscode.ExtensionContext;
    logs: Logs;
    private ossScanner: OssScannerService;
    private secretsScanner: SecretsScannerService;
    private iacScanner: IacScannerService;
    private ascaScanner: AscaScannerService;
    private containersScanner: ContainersScannerService;
    private selectedAIAssistant: string = 'unknown';
    private selectedChatExtensionId: string = '';
    private selectedNewChatOpen: string = '';
    private selectedChatOpenWithQueryCommand: string = '';
    private newSelectedChatOpenWithQueryCommand: string = '';
    private selectedChatclipboardPasteActionCommand: string = '';
    private claudeExtensionActivated: boolean = false;
    private chatOperationQueue: Promise<void> = Promise.resolve();
    // Keystroke helpers that timed out and could not be confirmed stopped. While any remain,
    // chat delivery is blocked: such a helper could still send a late paste or Enter.
    // Entries are removed only when the helper's exit is observed; a reload creates a new instance.
    private unconfirmedKeystrokeHelpers = new Set<ChildProcess>();


    constructor(
        context: vscode.ExtensionContext,
        logs: Logs,
        ossScanner: OssScannerService,
        secretsScanner: SecretsScannerService,
        iacScanner: IacScannerService,
        ascaScanner: AscaScannerService,
        containersScanner: ContainersScannerService
    ) {
        this.context = context;
        this.logs = logs;
        this.ossScanner = ossScanner;
        this.secretsScanner = secretsScanner;
        this.iacScanner = iacScanner;
        this.ascaScanner = ascaScanner;
        this.containersScanner = containersScanner;
    }

    /**
     * Runs a keystroke helper process and resolves only once it has exited, so callers
     * know the keystroke was delivered. The helpers (PowerShell / osascript) take a variable
     * time to start; without waiting, the clipboard could be restored before Ctrl+V fired,
     * pasting the user's previous clipboard instead of the prompt. A helper that does not
     * finish in time is killed so it cannot send a late keystroke. If it cannot be confirmed
     * stopped, the call still fails (so the caller is not left pending), but the helper is
     * recorded and chat delivery stays blocked until its exit is observed.
     */
    private runKeystrokeProcess(command: string, args: string[], options: { windowsHide?: boolean } = {}): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            let settled = false;
            let timedOut = false;
            let graceTimer: ReturnType<typeof setTimeout> | undefined;
            const finish = (error?: Error) => {
                if (settled) { return; }
                settled = true;
                clearTimeout(timer);
                if (graceTimer) { clearTimeout(graceTimer); }
                if (error) { reject(error); } else { resolve(); }
            };
            const tryKill = (signal?: NodeJS.Signals): boolean => {
                try { return child.kill(signal); } catch { return false; }
            };

            const child = spawn(command, args, options);
            const timer = setTimeout(() => {
                // Do not settle until the helper is confirmed gone: settling releases the chat
                // queue, and a still-running helper could send a late paste/Enter into the next request.
                timedOut = true;
                this.logs.warn(`${command} keystroke helper did not finish within ${constants.keystrokeProcessTimeoutMs}ms, stopping it`);
                const killSent = tryKill();
                graceTimer = setTimeout(() => {
                    this.logs.warn(`${command} keystroke helper still running after ${killSent ? 'kill' : 'failed kill'}, forcing SIGKILL`);
                    tryKill('SIGKILL');
                    graceTimer = setTimeout(() => {
                        // Report the failure now, but keep chat delivery blocked until the exit is seen.
                        this.unconfirmedKeystrokeHelpers.add(child);
                        this.logs.error(`${command} keystroke helper (pid ${child.pid}) could not be confirmed stopped; blocking chat requests until it exits`);
                        finish(new ChatDeliveryBlockedError(`${command} keystroke timed out and its helper could not be confirmed stopped`));
                    }, constants.keystrokeProcessKillGraceMs);
                }, constants.keystrokeProcessKillGraceMs);
            }, constants.keystrokeProcessTimeoutMs);

            child.on('error', (err) => {
                // After a timeout, errors (e.g. a failed kill) are not proof the helper stopped; wait for exit.
                if (!timedOut) { finish(err); }
            });
            child.on('exit', (code) => {
                if (this.unconfirmedKeystrokeHelpers.delete(child)) {
                    this.logs.info(`${command} keystroke helper (pid ${child.pid}) has exited; chat requests are unblocked`);
                }
                if (timedOut) {
                    finish(new Error(`${command} keystroke timed out after ${constants.keystrokeProcessTimeoutMs}ms and was stopped`));
                } else if (code === 0) {
                    finish();
                } else {
                    finish(new Error(`${command} keystroke exited with code ${code}`));
                }
            });
        });
    }

    /**
     * Runs chat operations one at a time. The paste-based flows share the system clipboard and
     * the chat input, so overlapping clicks could otherwise paste another request's prompt or
     * the restored clipboard, and save another request's prompt as the "original" clipboard.
     * The blocked-state check runs when a request reaches the front of the queue, so requests
     * queued behind a request whose helper could not be stopped are skipped before they touch
     * the clipboard or open a chat.
     */
    private runSerialized<T>(operation: () => Promise<T>, blockedResult: T): Promise<T> {
        const result = this.chatOperationQueue.then(() => {
            if (this.unconfirmedKeystrokeHelpers.size > 0) {
                this.logs.warn(`Chat request blocked: ${this.unconfirmedKeystrokeHelpers.size} keystroke helper(s) not confirmed stopped`);
                return blockedResult;
            }
            return operation();
        });
        this.chatOperationQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    private pressEnterWindows(): Promise<void> {
        const script = `
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.SendKeys]::SendWait("{ENTER}")
        `;

        return this.runKeystrokeProcess('powershell', ['-NoProfile', '-Command', script], { windowsHide: true });
    }

    private pressEnterMac(): Promise<void> {
        const script = `tell application "System Events" to key code 36`;
        return this.runKeystrokeProcess('osascript', ['-e', script]);
    }

    private async pressEnter(): Promise<void> {
        const platform = process.platform as Platform;

        try {
            switch (platform) {
                case Platform.WINDOWS:
                    await this.pressEnterWindows();
                    break;
                case Platform.MAC:
                    await this.pressEnterMac();
                    break;
                default:
                    throw new Error(`Unsupported platform: ${platform}`);
            }
        } catch (error) {
            this.logs.error(`Failed to press Enter on platform ${platform}: ${error}`);
            throw error;
        }
    }


    private pasteCmdWindows(): Promise<void> {
        const script = `
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.SendKeys]::SendWait("^v")
        `;

        return this.runKeystrokeProcess('powershell', ['-NoProfile', '-Command', script], { windowsHide: true });
    }

    private pasteCmdMac(): Promise<void> {
        const script = `tell application "System Events" to keystroke "v" using command down`;
        return this.runKeystrokeProcess('osascript', ['-e', script]);
    }

    private async pasteCmd(): Promise<void> {
        const platform = process.platform as Platform;

        try {
            switch (platform) {
                case Platform.WINDOWS:
                    await this.pasteCmdWindows();
                    break;
                case Platform.MAC:
                    await this.pasteCmdMac();
                    break;
                default:
                    throw new Error(`Unsupported platform: ${platform}`);
            }
        } catch (error) {
            this.logs.error(`Failed to paste on platform ${platform}: ${error}`);
            throw error;
        }
    }

    private async restoreClipboard(originalClipboard: string, question: string): Promise<void> {
        try {
            const currentClipboard = await vscode.env.clipboard.readText();
            if (currentClipboard !== question) {
                await vscode.env.clipboard.writeText(originalClipboard);
            }
        } catch (clipboardError) {
            this.logs.error('Error restoring clipboard:' + clipboardError);
        }
    }

    private async executeWithClipboard(
        question: string,
        executeFunction: () => Promise<void>
    ): Promise<void> {
        try {
            const originalClipboard = await vscode.env.clipboard.readText();
            await vscode.env.clipboard.writeText(question);

            try {
                await executeFunction();
                await vscode.env.clipboard.writeText(originalClipboard);
            } catch (pasteErr) {
                this.logs.error(`Failed to programmatically paste: ${pasteErr}`);
                await this.restoreClipboard(originalClipboard, question);
            }
        } catch (err) {
            this.logs.error(`Error in IDE integration: ${err}`);
            vscode.window.showInformationMessage("Failed to open Chat.");
        }
    }

    private async handleCursorIDE(question: string): Promise<void> {
        const executeFunction = async () => {
            await vscode.commands.executeCommand("composer.closeComposerTab");
            await vscode.commands.executeCommand("composer.newAgentChat");
            await vscode.commands.executeCommand("aichat.newfollowupaction");
            await new Promise(resolve => setTimeout(resolve, 100));
            await vscode.commands.executeCommand("editor.action.clipboardPasteAction");
            await this.pressEnter();
        };

        await this.executeWithClipboard(question, executeFunction);
    }

    private async handleWindsurfIDE(question: string): Promise<void> {
        const executeFunction = async () => {
            await vscode.commands.executeCommand("windsurf.prioritized.chat.openNewConversation");
            await new Promise(resolve => setTimeout(resolve, 300));
            await this.pasteCmd();
            await new Promise(resolve => setTimeout(resolve, 100));
            await this.pressEnter();
            await new Promise(resolve => setTimeout(resolve, 1500));
        };

        await this.executeWithClipboard(question, executeFunction);
    }

    private async handleKiroIDE(question: string) {
        const executeFunction = async () => {
            // Focusing the chat input is best-effort: continue so paste and submit still run.
            try {
                await vscode.commands.executeCommand("kiroAgent.focusChatInput");
            } catch (focusErr) {
                this.logs.warn(`Kiro focus command failed, continuing without it: ${focusErr}`);
            }
            await new Promise(resolve => setTimeout(resolve, 100));
            await vscode.commands.executeCommand("kiroAgent.newSession");
            await new Promise(resolve => setTimeout(resolve, 100));
            await this.pasteCmd();
            await new Promise(resolve => setTimeout(resolve, 100));
            await this.pressEnter();
            await new Promise(resolve => setTimeout(resolve, 1500));
        };

        await this.executeWithClipboard(question, executeFunction);
    }

    private async handleAntigravityIDE(question: string): Promise<void> {
        // Prompt goes straight to addContext (clipboard untouched on success); no readiness signal exists, so waits are fixed delays.
        try {
            // Always start from a fresh conversation
            await vscode.commands.executeCommand(constants.antigravityNewChatOpen);
            // Give the new conversation time to mount before filling it
            await new Promise(resolve => setTimeout(resolve, ANTIGRAVITY_NEW_CHAT_MOUNT_DELAY_MS));
            // addContext fills (and focuses) the chat input with the plain prompt text; it does not submit
            await vscode.commands.executeCommand(constants.antigravityAddContextCommand, question);
            await new Promise(resolve => setTimeout(resolve, ANTIGRAVITY_ADD_CONTEXT_SETTLE_DELAY_MS));
            // triggerSend submits the input
            await vscode.commands.executeCommand(constants.antigravityTriggerSendCommand);
        } catch (err) {
            this.logs.error(`Failed to send prompt to Antigravity chat: ${err}`);
            // Same safety net as the other IDEs: copy the prompt to the clipboard and tell the user, since the hidden commands may be renamed in a new Antigravity release
            try {
                await vscode.env.clipboard.writeText(question);
            } catch (clipboardErr) {
                this.logs.error(`Failed to copy prompt to clipboard: ${clipboardErr}`);
            }
            vscode.window.showInformationMessage(
                "Could not send the prompt to Antigravity chat. It has been copied to your clipboard; paste it into the chat."
            );
        }
    }

    private setSelectedAIAssistant(userPreferenceAIAssistant: string, copilotAvailable: boolean, claudeAvailable: boolean, codexAvailable: boolean): string | null {
        let assistantType: string | null = null;
        this.logs.debug(`setSelectedAIAssistant - copilotAvailable: ${copilotAvailable}, claudeAvailable: ${claudeAvailable}, codexAvailable: ${codexAvailable}`);

        const unavailableMap: Record<string, { extensionName: string; extensionId: string }> = {
            'Copilot': { extensionName: 'GitHub Copilot Chat', extensionId: constants.copilotChatExtensionId },
            'Claude': { extensionName: 'Claude Code Extension', extensionId: constants.claudeChatExtensionId },
            'Codex': { extensionName: 'Codex Extension', extensionId: constants.codexChatExtensionId },
        };

        const availabilityMap: Record<string, boolean> = {
            'Copilot': copilotAvailable,
            'Claude': claudeAvailable,
            'Codex': codexAvailable,
        };

        if (unavailableMap[userPreferenceAIAssistant] && availabilityMap[userPreferenceAIAssistant] === false) {
            const { extensionName, extensionId } = unavailableMap[userPreferenceAIAssistant];

            vscode.window.showErrorMessage(
                `${extensionName} is not installed. To use ${userPreferenceAIAssistant} for AI assistance, please install it and reload your IDE.`,
                `Install ${extensionName}`
            ).then(selection => {
                if (selection === `Install ${extensionName}`) {
                    vscode.commands.executeCommand('workbench.extensions.search', extensionId);
                }
            });
            this.logs.error(`[DEBUG] ${extensionName} (${extensionId}) not found. User cannot use ${userPreferenceAIAssistant}.`);
            return null;
        } else {
            this.logs.debug(`User preference from settings: ${userPreferenceAIAssistant}`);
            if (userPreferenceAIAssistant === 'Copilot' && copilotAvailable) {
                assistantType = constants.copilotAssistantName;
                this.selectedChatExtensionId = constants.copilotChatExtensionId;
                this.selectedNewChatOpen = constants.copilotNewChatOpen;
                this.selectedChatOpenWithQueryCommand = constants.copilotChatOpenWithQueryCommand;
                this.newSelectedChatOpenWithQueryCommand = constants.newCopilotChatOpenWithQueryCommand;
                this.logs.debug(`Selected Copilot (user preference)`);
            } else if (userPreferenceAIAssistant === 'Claude' && claudeAvailable) {
                assistantType = constants.claudeAssistantName;
                this.selectedChatExtensionId = constants.claudeChatExtensionId;
                this.selectedNewChatOpen = constants.claudeNewChatOpen;
                this.selectedChatOpenWithQueryCommand = constants.claudeChatOpenWithQueryCommand;
                this.newSelectedChatOpenWithQueryCommand = constants.newclaudeChatOpenWithQueryCommand;
                this.selectedChatclipboardPasteActionCommand = constants.claudeChatclipboardPasteActionCommand;
                this.logs.debug(`Selected Claude (user preference)`);
            } else if (userPreferenceAIAssistant === 'Codex' && codexAvailable) {
                assistantType = constants.codexAssistantName;
                this.selectedChatExtensionId = constants.codexChatExtensionId;
                this.selectedNewChatOpen = constants.codexNewChatOpen;
                this.selectedChatclipboardPasteActionCommand = constants.codexChatclipboardPasteActionCommand;
                this.logs.debug(`Selected Codex (user preference)`);
            }
        }

        this.logs.debug(`Final assistant type: ${assistantType}`);
        this.logs.debug(`Extension ID: ${this.selectedChatExtensionId}`);
        this.logs.debug(`New Chat Command: ${this.selectedNewChatOpen}`);
        this.logs.debug(`Chat Open With Query Command: ${this.selectedChatOpenWithQueryCommand}`);
        this.logs.debug(`New Chat Open With Query Command: ${this.newSelectedChatOpenWithQueryCommand}`);

        return assistantType;
    }

    /**
     * Sends the prompt to the AI assistant that applies in this IDE, one request at a time.
     * Returns the assistant actually used (for telemetry), or null when none was available
     * or delivery was skipped because a keystroke helper could not be confirmed stopped.
     */
    private openChatWithPrompt(question: string, fileContext?: { filePath?: string; line?: number }, isRemediationFlow: boolean = true): Promise<string | null> {
        return this.runSerialized(() => this.openChatWithPromptNow(question, fileContext, isRemediationFlow), null)
            .catch(error => {
                if (error instanceof ChatDeliveryBlockedError) {
                    this.logs.error(`Chat delivery skipped: ${error.message}`);
                    return null;
                }
                throw error;
            });
    }

    private async openChatWithPromptNow(question: string, fileContext?: { filePath?: string; line?: number }, isRemediationFlow: boolean = true): Promise<string | null> {

        const isNonVsCodeIde = isIDE(constants.cursorAgent)
            || isIDE(constants.windsurfAgent)
            || isIDE(constants.windsurfNextAgent)
            || isIDE(constants.devinAgent)
            || isIDE(constants.devinNextAgent)
            || isIDE(constants.kiroAgent)
            || isIDE(constants.antigravityAgent);

        if (isNonVsCodeIde) {
            const config = vscode.workspace.getConfiguration(constants.getAiAssistantConfigSection());
            const preferNative = config.get<boolean>('Prefer Native AI Assistant', true);

            if (preferNative) {
                // Prefer Native AI Assistant is enabled: use native IDE AI directly, ignore dropdown
                const nativeProvider = await this.sendToNativeAssistant(question);
                if (nativeProvider) {
                    return nativeProvider;
                }
                if (isIDE(constants.antigravityAgent)) {
                    await this.handleAntigravityIDE(question);
                    return;
                }
            }

            // Prefer Native AI Assistant is unchecked: use dropdown value
            const userPreference = config.get<string>('AI Assistant', 'Copilot');
            const claudeExtension = vscode.extensions.getExtension(constants.claudeChatExtensionId);
            const codexExtension = vscode.extensions.getExtension(constants.codexChatExtensionId);

            if (userPreference === 'Claude' && claudeExtension !== undefined) {
                this.selectedChatExtensionId = constants.claudeChatExtensionId;
                this.selectedNewChatOpen = constants.claudeNewChatOpen;
                this.selectedChatOpenWithQueryCommand = constants.claudeChatOpenWithQueryCommand;
                this.newSelectedChatOpenWithQueryCommand = constants.newclaudeChatOpenWithQueryCommand;
                this.selectedChatclipboardPasteActionCommand = constants.claudeChatclipboardPasteActionCommand;
                await this.sendPromptToChatUseCopyPass(question);
                return AI_PROVIDER_CLAUDE;
            }

            if (userPreference === 'Codex' && codexExtension !== undefined) {
                this.selectedChatExtensionId = constants.codexChatExtensionId;
                this.selectedNewChatOpen = constants.codexNewChatOpen;
                this.selectedChatclipboardPasteActionCommand = constants.codexChatclipboardPasteActionCommand;
                await this.sendPromptToCodex(question, fileContext, isRemediationFlow);
                return AI_PROVIDER_CODEX;
            }

            // Fallback: use native IDE AI
            const fallbackProvider = await this.sendToNativeAssistant(question);
            if (fallbackProvider) {
                return fallbackProvider;
            }
            if (isIDE(constants.antigravityAgent)) {
                await this.handleAntigravityIDE(question);
                return;
            }
        }
        const copilotChatExtension = vscode.extensions.getExtension(constants.copilotChatExtensionId);
        const claudeChatExtension = vscode.extensions.getExtension(constants.claudeChatExtensionId);
        const codexChatExtension = vscode.extensions.getExtension(constants.codexChatExtensionId);

        this.logs.debug(`Copilot Extension ID: ${constants.copilotChatExtensionId} - Found: ${copilotChatExtension}`);
        this.logs.debug(`Claude Extension ID: ${constants.claudeChatExtensionId} - Found: ${claudeChatExtension}`);
        this.logs.debug(`Codex Extension ID: ${constants.codexChatExtensionId} - Found: ${codexChatExtension}`);

        const config = vscode.workspace.getConfiguration(constants.getAiAssistantConfigSection());

        const userPreferenceAIAssistant = config.get<string>('AI Assistant', 'Copilot');

        const selectedAssistant = this.setSelectedAIAssistant(
            userPreferenceAIAssistant,
            copilotChatExtension !== undefined,
            claudeChatExtension !== undefined,
            codexChatExtension !== undefined
        );

        if (!selectedAssistant) {
            this.logs.error('No AI assistant could be selected');
            return null;
        }
        try {
            if (selectedAssistant === constants.claudeAssistantName) {
                await this.sendPromptToChatUseCopyPass(question);
            } else if (selectedAssistant === constants.codexAssistantName) {
                await this.sendPromptToCodex(question, fileContext, isRemediationFlow);
            } else {
                await vscode.commands.executeCommand(this.selectedNewChatOpen);
                await vscode.commands.executeCommand(this.newSelectedChatOpenWithQueryCommand, { query: `${question}` });
                this.logs.debug(`Successfully sent query with ${this.newSelectedChatOpenWithQueryCommand}`);
            }
        } catch (error) {
            if (error.message.includes(`command '${this.newSelectedChatOpenWithQueryCommand}' not found`)) {
                await vscode.commands.executeCommand(this.newSelectedChatOpenWithQueryCommand, { query: `${question}` });
            }
        }
        return toAiProviderName(selectedAssistant);
    }

    /**
     * Sends the prompt to the IDE's own AI assistant (Cursor, Cascade in Windsurf/Devin, Kiro).
     * Returns the assistant name, or null when this IDE has no native assistant.
     */
    private async sendToNativeAssistant(question: string): Promise<string | null> {
        const ideKind = getIdeKind();
        if (ideKind === "cursor") {
            await this.handleCursorIDE(question);
        } else if (ideKind === "windsurf" || ideKind === "devin") {
            await this.handleWindsurfIDE(question);
        } else if (ideKind === "kiro") {
            await this.handleKiroIDE(question);
        } else {
            return null;
        }
        return getIdeInfo().nativeAiProvider ?? null;
    }

    private async sendPromptToCodexImplementTodo(question: string, fileContext: { filePath: string; line?: number }): Promise<boolean> {
        try {
            const workspaceFolder = getWorkspaceFolder(fileContext.filePath);
            await vscode.commands.executeCommand(constants.codexImplementTodoCommand, {
                fileName: fileContext.filePath,
                cwd: workspaceFolder?.uri.fsPath,
                line: fileContext.line ?? 0,
                comment: question,
            });
            this.logs.debug(`Successfully sent prompt to Codex via ${constants.codexImplementTodoCommand}`);
            return true;
        } catch (error) {
            const isCommandNotFound = error instanceof Error && error.message.includes(`command '${constants.codexImplementTodoCommand}' not found`);
            if (isCommandNotFound) {
                this.logs.debug(`Codex ${constants.codexImplementTodoCommand} command not found, will use fallback`);
            } else {
                this.logs.warn(`Codex ${constants.codexImplementTodoCommand} rejected after invocation (command may not be atomic; a duplicate prompt may already be visible in Codex), using fallback: ${error}`);
            }
            return false;
        }
    }

    private async sendPromptToCodex(question: string, fileContext?: { filePath?: string; line?: number }, isRemediationFlow: boolean = true): Promise<void> {
        const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

        if (isRemediationFlow && fileContext?.filePath) {
            if (await this.sendPromptToCodexImplementTodo(question, { filePath: fileContext.filePath, line: fileContext.line })) {
                return;
            }
        }

        const codexExtension = vscode.extensions.getExtension(constants.codexChatExtensionId);
        if (codexExtension && !codexExtension.isActive) {
            await codexExtension.activate();
        }
        await vscode.commands.executeCommand(constants.codexOpenSidebarCommand);
        await sleep(800);
        await vscode.commands.executeCommand(constants.codexNewChatOpen);
        await sleep(400);
        await vscode.env.clipboard.writeText(question);
        await sleep(200);
        await vscode.commands.executeCommand(this.selectedChatclipboardPasteActionCommand);
        await this.pressEnter();
    }

    //Send prompt via clipboard paste
    private async sendPromptToChatUseCopyPass(question: string) {
        const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

        const claudeExtension = vscode.extensions.getExtension(constants.claudeChatExtensionId);
        if (!claudeExtension.isActive) {
            await claudeExtension.activate();
            this.claudeExtensionActivated = false;
        }

        // Always open the sidebar (safe if already open, ensures it's visible when closed).
        // The sidebar webview needs time to initialize — use a longer delay on first activation.
        // Always use a consistent 800ms delay since the sidebar may have been closed between calls.
        await vscode.commands.executeCommand(constants.claudeSidebarOpen);
        await sleep(this.claudeExtensionActivated ? 600 : 900);
        this.claudeExtensionActivated = true;
        // Always start a new conversation so previous context is not reused
        await vscode.commands.executeCommand(constants.claudeNewChatOpen);
        await sleep(400);
        await vscode.env.clipboard.writeText(question);
        await sleep(200);
        await vscode.commands.executeCommand(this.selectedChatclipboardPasteActionCommand);
        await this.pressEnter();
    }

    private getFileContext(item: HoverData | SecretsHoverData | AscaHoverData | ContainersHoverData | IacHoverData): { filePath?: string; line?: number } {
        if (isContainersHoverData(item)) {
            return { filePath: vscode.window.activeTextEditor?.document.uri.fsPath, line: item.location?.line };
        }
        const line = isAscaHoverData(item) || isIacHoverData(item) || isSecretsHoverData(item) ? item.location?.line : item.line;
        return { filePath: item.filePath, line };
    }

    private logUserEvent(EventType: string, subType: string, item: HoverData | SecretsHoverData | AscaHoverData | ContainersHoverData | IacHoverData, totalCount?: number): void {
        emitHoverClickEvent(subType, item, "", totalCount);
    }



    public registerCopilotChatCommand() {
        this.context.subscriptions.push(
            vscode.commands.registerCommand(commands.openAIChat, async (item: HoverData | SecretsHoverData | AscaHoverData | ContainersHoverData | IacHoverData) => {
                const isSecrets = isSecretsHoverData(item);
                let question = '';
                if (isSecrets) {
                    question = SECRET_REMEDIATION_PROMPT(item.title, item.description, item.severity);
                } else if (isAscaHoverData(item)) {
                    question = ASCA_REMEDIATION_PROMPT(item.ruleName, item.description, item.severity, item.remediationAdvise, item.location.line);
                } else if (isContainersHoverData(item)) {
                    question = CONTAINERS_REMEDIATION_PROMPT(item.fileType, item.imageName, item.imageTag, item.status);
                } else if (isIacHoverData(item)) {
                    question = IAC_REMEDIATION_PROMPT(item.title, item.description, item.severity, item.fileType, item.expectedValue, item.actualValue, item.location.line);
                } else {
                    question = SCA_REMEDIATION_PROMPT(item.packageName, item.version, item.packageManager, item.status);
                }
                let aiProvider: string | null = null;
                let failureReason: string | undefined;
                try {
                    if (isIDE(constants.kiroAgent)) {
                        let line = isAscaHoverData(item) || isContainersHoverData(item) || isIacHoverData(item) || isSecretsHoverData(item) ? item.location.line : item.line;
                        question = `In ${item.filePath} line ${line} \n${question}`
                    }
                    aiProvider = await this.openChatWithPrompt(question, this.getFileContext(item), true);
                    if (!aiProvider) {
                        failureReason = "No AI assistant available";
                    }
                } catch (error) {
                    failureReason = String(error?.message ?? error);
                    this.logs.error(`Error opening Chat: ${error}`);
                    vscode.window.showErrorMessage(`Failed to open Chat: ${error}`);
                } finally {
                    emitRemediationEvent(item, aiProvider, failureReason);
                }
            })
        );
        this.context.subscriptions.push(
            vscode.commands.registerCommand(commands.viewDetails, async (item: HoverData | SecretsHoverData | AscaHoverData | ContainersHoverData | IacHoverData) => {
                const isSecrets = isSecretsHoverData(item);
                let question = '';

                if (isSecrets) {
                    question = SECRETS_EXPLANATION_PROMPT(item.title, item.description, item.severity);
                } else if (isAscaHoverData(item)) {
                    question = ASCA_EXPLANATION_PROMPT(item.ruleName, item.description, item.severity);
                } else if (isContainersHoverData(item)) {
                    question = CONTAINERS_EXPLANATION_PROMPT(item.fileType, item.imageName, item.imageTag, item.status);
                } else if (isIacHoverData(item)) {
                    question = IAC_EXPLANATION_PROMPT(item.title, item.description, item.severity, item.fileType, item.expectedValue, item.actualValue);
                } else {
                    question = SCA_EXPLANATION_PROMPT(item.packageName, item.version, item.status, item.vulnerabilities);
                }
                let aiProvider: string | null = null;
                try {
                    aiProvider = await this.openChatWithPrompt(question, this.getFileContext(item), false);
                } catch (error) {
                    this.logs.error(`Error opening Chat: ${error}`);
                    vscode.window.showErrorMessage(`Failed to open Chat: ${error}`);
                } finally {
                    emitHoverClickEvent(constants.viewDetails, item, aiProvider ?? "", 1);
                }
            })
        );

        this.context.subscriptions.push(
            vscode.commands.registerCommand(commands.ignorePackage, async (item: HoverData | SecretsHoverData | IacHoverData | AscaHoverData | ContainersHoverData) => {
                this.logUserEvent("click", TELEMETRY_CLICK_SUB_TYPE.ignoreVul, item, 1);


                try {
                    let workspaceFolder: vscode.WorkspaceFolder;

                    if (isIacHoverData(item)) {
                        const iacItem = item as IacHoverData & { originalFilePath?: string };
                        workspaceFolder = getWorkspaceFolder(iacItem.originalFilePath);
                    } else if (isContainersHoverData(item)) {
                        workspaceFolder = vscode.workspace.workspaceFolders?.[0];
                        if (!workspaceFolder) {
                            vscode.window.showErrorMessage("No workspace folder found.");
                            return;
                        }
                    } else {
                        workspaceFolder = getWorkspaceFolder(item.filePath);
                    }
                    if (!workspaceFolder) {
                        vscode.window.showErrorMessage("No workspace folder found.");
                        return;
                    }

                    const ignoreManager = IgnoreFileManager.getInstance();
                    ignoreManager.initialize(workspaceFolder);

                    if (isIacHoverData(item)) {
                        ignoreManager.addIgnoredEntryIac({
                            title: item.title || "",
                            similarityId: item.similarityId || "",
                            filePath: item.originalFilePath,
                            line: (item.location?.line || 0),
                            severity: item.severity,
                            description: item.description,
                            dateAdded: new Date().toISOString()
                        });
                        vscode.window.showInformationMessage(`IaC finding '${item.title}' ignored successfully.`);
                        const document = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === item.originalFilePath)
                            ?? await vscode.workspace.openTextDocument(item.originalFilePath);
                        if (this.iacScanner && this.iacScanner.scan) {
                            await this.iacScanner.scan(document, this.logs);
                        }
                        this.containersScanner.recomputeGutterForLine(document.uri, item.location?.line || 0);

                    }
                    else if (isSecretsHoverData(item)) {
                        ignoreManager.addIgnoredEntrySecrets({
                            title: item.title || "",
                            filePath: item.filePath,
                            line: (item.location?.line || 0) + 1,
                            severity: item.severity,
                            description: item.description,
                            dateAdded: new Date().toISOString(),
                            secretValue: item.secretValue
                        });

                        vscode.window.showInformationMessage(`Secret '${item.title}' ignored successfully.`);

                        const document = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === item.filePath)
                            ?? await vscode.workspace.openTextDocument(item.filePath);
                        const secretsScannerForScan = this.secretsScanner as SecretsScannerService;
                        await secretsScannerForScan.scan(document, this.logs);
                    }
                    else if (isAscaHoverData(item)) {
                        ignoreManager.addIgnoredEntryAsca({
                            ruleName: item.ruleName,
                            ruleId: item.ruleId!,
                            filePath: item.filePath || '',
                            line: (item.location?.line || 0),
                            severity: item.severity,
                            description: item.description,
                            dateAdded: new Date().toISOString(),
                            problematicLine: item.problematicLine
                        });

                        vscode.window.showInformationMessage(`ASCA rule '${item.ruleName}' ignored successfully.`);

                        const document = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === (item.filePath || ''))
                            ?? await vscode.workspace.openTextDocument(item.filePath || '');
                        if (this.ascaScanner && this.ascaScanner.scan) {
                            await this.ascaScanner.scan(document, this.logs);
                        }
                    }
                    else if (isContainersHoverData(item)) {
                        ignoreManager.addIgnoredEntryContainers({
                            imageName: item.imageName,
                            imageTag: item.imageTag,
                            filePath: vscode.window.activeTextEditor?.document.uri.fsPath || '',
                            line: (item.location?.line || 0) + 1,
                            severity: item.status,
                            description: item.vulnerabilities && item.vulnerabilities.length > 0 ?
                                item.vulnerabilities.map(v => `${v.cve}: ${v.severity}`).join(', ') :
                                undefined,
                            dateAdded: new Date().toISOString()
                        });

                        vscode.window.showInformationMessage(`Container ${item.imageName}:${item.imageTag} ignored successfully.`);

                        const document = vscode.window.activeTextEditor?.document;
                        if (document && this.containersScanner && this.containersScanner.shouldScanFile(document)) {
                            await this.containersScanner.scan(document, this.logs);
                        }
                        if (document) {
                            this.iacScanner.recomputeGutterForLine(document.uri, item.location?.line || 0);
                        }

                    }
                    else {
                        ignoreManager.addIgnoredEntry({
                            packageManager: item.packageManager,
                            packageName: item.packageName,
                            packageVersion: item.version,
                            filePath: item.filePath,
                            line: item.line,
                            severity: item.status,
                            description: item.vulnerabilities ?
                                item.vulnerabilities.map(v => `${v.cve}: ${v.description}`).join(', ') :
                                undefined,
                            dateAdded: new Date().toISOString()
                        });
                        vscode.window.showInformationMessage(`Package ${item.packageName}@${item.version} ignored successfully.`);

                        const document = vscode.workspace.textDocuments.find(doc => doc.uri.fsPath === item.filePath)
                            ?? await vscode.workspace.openTextDocument(item.filePath);
                        const scanner = this.ossScanner as OssScannerService;
                        if (scanner.shouldScanFile(document)) {
                            await scanner.scan(document, this.logs);
                        }
                    }
                } catch (err) {
                    this.logs.error(`Failed to ignore: ${err}`);
                    vscode.window.showErrorMessage(`Failed to ignore: ${err}`);
                }
            })
        );



        this.context.subscriptions.push(
            vscode.commands.registerCommand(commands.ignoreAll, async (item: HoverData | ContainersHoverData) => {
                let ignoredCount = 0;
                try {
                    if (isContainersHoverData(item)) {
                        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
                        if (!workspaceFolder) {
                            vscode.window.showErrorMessage("No workspace folder found.");
                            return;
                        }

                        const ignoreManager = getInitializedIgnoreManager(workspaceFolder);
                        const scanner = this.containersScanner as ContainersScannerService;

                        const { affected: affectedFiles, count } = await findAndIgnoreMatchingContainersInWorkspace(item, scanner, ignoreManager, this.logs);
                        ignoredCount = count;
                        await rescanContainerFiles(affectedFiles, scanner, this.logs);

                        vscode.window.showInformationMessage(
                            `Ignored ${item.imageName}@${item.imageTag} in ${affectedFiles.size} files.`
                        );
                    } else {
                        const ossItem = item as HoverData;
                        const workspaceFolder = getWorkspaceFolder(ossItem.filePath);
                        const ignoreManager = getInitializedIgnoreManager(workspaceFolder);
                        const scanner = this.ossScanner as OssScannerService;

                        const { affected: affectedFiles, count } = findAndIgnoreMatchingPackages(ossItem, scanner, ignoreManager);
                        ignoredCount = count;
                        await rescanFiles(affectedFiles, scanner, this.logs);

                        vscode.window.showInformationMessage(
                            `Ignored ${ossItem.packageName}@${ossItem.version} in ${affectedFiles.size} files.`
                        );
                    }
                } catch (err) {
                    this.logs.error(`Failed to ignore all: ${err}`);
                    vscode.window.showErrorMessage(`Failed to ignore all: ${err}`);
                } finally {
                    this.logUserEvent("click", constants.ignoreAll, item, ignoredCount);
                }
            })
        );

    }
}
