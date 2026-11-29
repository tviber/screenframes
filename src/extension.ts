import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { findFfmpegBinary, listAudioDevices } from './audio/ffmpegDiscovery';
import { getConfig, type ScreenFramesConfig } from './config';
import { buildDiffFrames } from './core/diffEngine';
import { SessionRecorder, type SessionStatusSnapshot } from './recorder/sessionRecorder';
import {
  deleteRecording,
  listRecordings,
  loadRecording,
  resolveOutputDir,
  writeDiffFramesAtomic,
  type RecordingSummaryItem
} from './storage/recordingStore';
import {
  formatDurationMs,
  RecordingTreeItem,
  RecordingsTreeProvider
} from './views/recordingsTreeProvider';
import { PreviewPanelManager } from './webview/previewPanel';

let sessionRecorder: SessionRecorder | undefined;
let statusTimer: NodeJS.Timeout | undefined;

function getPrimaryWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
  const activeDoc = vscode.window.activeTextEditor?.document;
  if (activeDoc) {
    const folder = vscode.workspace.getWorkspaceFolder(activeDoc.uri);
    if (folder) {
      return folder;
    }
  }
  return vscode.workspace.workspaceFolders?.[0];
}

function getEffectiveOutputDir(context: vscode.ExtensionContext): string {
  const config = getConfig();
  const folder = getPrimaryWorkspaceFolder();
  return resolveOutputDir(
    config.outputDir,
    folder?.uri.fsPath,
    context.globalStorageUri.fsPath
  );
}

async function resolveTargetRecording(
  target: unknown,
  outputDir: string
): Promise<{ recordingDir: string; recordingJsonPath: string; title: string } | undefined> {
  if (target instanceof RecordingTreeItem) {
    return {
      recordingDir: target.summary.recordingDir,
      recordingJsonPath: target.summary.recordingJsonPath,
      title: target.summary.title
    };
  }

  if (
    target &&
    typeof target === 'object' &&
    'recordingDir' in target &&
    'recordingJsonPath' in target
  ) {
    const item = target as RecordingSummaryItem;
    return {
      recordingDir: item.recordingDir,
      recordingJsonPath: item.recordingJsonPath,
      title: item.title
    };
  }

  if (target instanceof vscode.Uri) {
    const fsPath = target.fsPath;
    if (path.basename(fsPath) === 'recording.json') {
      return {
        recordingDir: path.dirname(fsPath),
        recordingJsonPath: fsPath,
        title: path.basename(path.dirname(fsPath))
      };
    }
    return {
      recordingDir: fsPath,
      recordingJsonPath: path.join(fsPath, 'recording.json'),
      title: path.basename(fsPath)
    };
  }

  const recordings = await listRecordings(outputDir);
  if (recordings.length === 0) {
    void vscode.window.showInformationMessage('No ScreenFrames recordings found yet.');
    return undefined;
  }

  const picked = await vscode.window.showQuickPick(
    recordings.map((r) => ({
      label: r.title,
      description: `${formatDurationMs(r.durationMs)} · ${r.fileCount} files`,
      detail: r.recordingDir,
      summary: r
    })),
    { placeHolder: 'Select a ScreenFrames recording' }
  );

  if (!picked) {
    return undefined;
  }

  return {
    recordingDir: picked.summary.recordingDir,
    recordingJsonPath: picked.summary.recordingJsonPath,
    title: picked.summary.title
  };
}

export function activate(context: vscode.ExtensionContext): void {
  const recorder = new SessionRecorder();
  sessionRecorder = recorder;

  const treeProvider = new RecordingsTreeProvider(() => getEffectiveOutputDir(context));
  const treeView = vscode.window.createTreeView('screenframes.recordings', {
    treeDataProvider: treeProvider,
    showCollapseAll: false
  });

  const recordStatusItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  recordStatusItem.command = 'screenframes.toggleRecording';

  const markerStatusItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    99
  );
  markerStatusItem.command = 'screenframes.addMarker';
  markerStatusItem.text = '$(bookmark) Marker';
  markerStatusItem.tooltip = 'Add chapter/timestamp marker (Cmd+Alt+M / Ctrl+Alt+M)';

  const updateStatusBar = (snapshot: SessionStatusSnapshot): void => {
    const isRecording = snapshot.state === 'recording';
    void vscode.commands.executeCommand('setContext', 'screenframes.isRecording', isRecording);

    if (statusTimer) {
      clearInterval(statusTimer);
      statusTimer = undefined;
    }

    switch (snapshot.state) {
      case 'idle': {
        recordStatusItem.text = '$(record) ScreenFrames';
        recordStatusItem.tooltip = 'Start ScreenFrames recording';
        recordStatusItem.backgroundColor = undefined;
        markerStatusItem.hide();
        break;
      }
      case 'starting': {
        recordStatusItem.text = '$(sync~spin) Starting Mic...';
        recordStatusItem.tooltip = 'Initializing microphone and recording session...';
        recordStatusItem.backgroundColor = undefined;
        markerStatusItem.hide();
        break;
      }
      case 'recording': {
        const refreshElapsed = () => {
          const elapsed = snapshot.startPerfNow
            ? Math.max(0, performance.now() - snapshot.startPerfNow)
            : 0;
          recordStatusItem.text = `$(debug-stop) REC ${formatDurationMs(elapsed)}`;
        };
        refreshElapsed();
        recordStatusItem.tooltip = 'Stop ScreenFrames recording';
        recordStatusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
        markerStatusItem.show();
        statusTimer = setInterval(refreshElapsed, 500);
        break;
      }
      case 'stopping': {
        recordStatusItem.text = '$(sync~spin) Saving...';
        recordStatusItem.tooltip = 'Saving recording and exporting diff frames...';
        recordStatusItem.backgroundColor = undefined;
        markerStatusItem.hide();
        break;
      }
    }

    recordStatusItem.show();
  };

  updateStatusBar(recorder.getStatusSnapshot());
  const statusSub = recorder.onDidChangeStatus(updateStatusBar);
  const audioErrorSub = recorder.onDidAudioError((err) => {
    void vscode.window.showWarningMessage(
      `ScreenFrames microphone capture stopped unexpectedly (code recording continues): ${err.message}`
    );
  });

  const startRecording = async (): Promise<void> => {
    if (recorder.getState() !== 'idle') {
      void vscode.window.showWarningMessage(
        `ScreenFrames is currently ${recorder.getState()}.`
      );
      return;
    }

    const baseConfig = getConfig();
    let effectiveConfig: ScreenFramesConfig = baseConfig;
    let ffmpegPath: string | undefined;

    if (baseConfig.recordAudio) {
      const found = await findFfmpegBinary(baseConfig.ffmpegPath);
      if (!found) {
        const choice = await vscode.window.showWarningMessage(
          'FFmpeg was not found, so microphone audio cannot be recorded. Install FFmpeg (e.g. brew install ffmpeg) or configure screenframes.ffmpegPath.',
          { modal: true },
          'Record Without Audio',
          'Configure ffmpegPath'
        );
        if (choice === 'Record Without Audio') {
          effectiveConfig = { ...baseConfig, recordAudio: false };
        } else if (choice === 'Configure ffmpegPath') {
          await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'screenframes.ffmpegPath'
          );
          return;
        } else {
          return;
        }
      } else {
        ffmpegPath = found;
      }
    }

    const folder = getPrimaryWorkspaceFolder();
    const outputDir = resolveOutputDir(
      effectiveConfig.outputDir,
      folder?.uri.fsPath,
      context.globalStorageUri.fsPath
    );

    try {
      await recorder.start({
        config: effectiveConfig,
        outputDir,
        workspaceName: folder?.name,
        workspaceRoot: folder?.uri.fsPath,
        extensionVersion: String(context.extension.packageJSON.version ?? '0.0.2'),
        ffmpegPath
      });
      void vscode.window.setStatusBarMessage(
        `ScreenFrames recording started${effectiveConfig.recordAudio ? ' (mic active)' : ' (code only)'}`,
        3000
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`Failed to start ScreenFrames recording: ${message}`);
    }
  };

  const stopRecording = async (): Promise<void> => {
    if (recorder.getState() !== 'recording') {
      void vscode.window.showInformationMessage('No active ScreenFrames recording to stop.');
      return;
    }

    try {
      const result = await recorder.stop();
      treeProvider.refresh();

      const action = await vscode.window.showInformationMessage(
        `Saved recording "${result.recording.title}" (${formatDurationMs(result.recording.durationMs)}, ${result.recording.stats.fileCount} files, ${result.recording.stats.eventCount} events).`,
        'Preview Recording',
        'Open recording.json',
        'Reveal Folder'
      );

      if (action === 'Preview Recording') {
        await PreviewPanelManager.openOrReveal(context.extensionUri, result.recordingDir, () =>
          treeProvider.refresh()
        );
      } else if (action === 'Open recording.json') {
        const doc = await vscode.workspace.openTextDocument(
          vscode.Uri.file(result.recordingJsonPath)
        );
        await vscode.window.showTextDocument(doc, { preview: false });
      } else if (action === 'Reveal Folder') {
        await vscode.commands.executeCommand(
          'revealFileInOS',
          vscode.Uri.file(result.recordingJsonPath)
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(`Failed to stop ScreenFrames recording: ${message}`);
    }
  };

  context.subscriptions.push(
    recorder,
    treeView,
    recordStatusItem,
    markerStatusItem,
    statusSub,
    audioErrorSub,
    vscode.commands.registerCommand('screenframes.startRecording', startRecording),
    vscode.commands.registerCommand('screenframes.stopRecording', stopRecording),
    vscode.commands.registerCommand('screenframes.toggleRecording', async () => {
      if (recorder.getState() === 'idle') {
        await startRecording();
      } else if (recorder.getState() === 'recording') {
        await stopRecording();
      }
    }),
    vscode.commands.registerCommand('screenframes.addMarker', async () => {
      if (recorder.getState() !== 'recording') {
        void vscode.window.showInformationMessage(
          'Start a ScreenFrames recording before adding a marker.'
        );
        return;
      }
      // Capture timestamp BEFORE awaiting user input so the marker aligns with the spoken moment
      const capturedAtPerfNow = performance.now();
      const label = await vscode.window.showInputBox({
        prompt: 'Enter marker / chapter label',
        placeHolder: 'e.g. Introduce parser refactor, Explain diff highlight'
      });
      if (!label || !label.trim()) {
        return;
      }
      const marker = recorder.addMarker(label, capturedAtPerfNow);
      if (marker) {
        void vscode.window.setStatusBarMessage(
          `$(bookmark) Marker added at ${formatDurationMs(marker.t)}: ${marker.label}`,
          3000
        );
      }
    }),
    vscode.commands.registerCommand('screenframes.selectAudioDevice', async () => {
      const cfg = vscode.workspace.getConfiguration('screenframes');
      const config = getConfig();
      const ffmpegPath = await findFfmpegBinary(config.ffmpegPath);

      if (!ffmpegPath) {
        const action = await vscode.window.showWarningMessage(
          'FFmpeg was not found. Configure screenframes.ffmpegPath or disable audio recording.',
          'Configure ffmpegPath',
          'Disable Audio (Code Only)'
        );
        if (action === 'Configure ffmpegPath') {
          await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'screenframes.ffmpegPath'
          );
        } else if (action === 'Disable Audio (Code Only)') {
          await cfg.update('recordAudio', false, vscode.ConfigurationTarget.Global);
        }
        return;
      }

      const devices = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'ScreenFrames: Scanning microphone devices...'
        },
        () => listAudioDevices(ffmpegPath)
      );

      interface MicPickItem extends vscode.QuickPickItem {
        deviceValue?: string;
        disableAudio?: boolean;
      }

      const items: MicPickItem[] = [
        {
          label: '$(mic) Default System Microphone',
          description: 'default',
          detail: 'Use the operating system default audio input device',
          deviceValue: 'default'
        },
        ...devices.map((d) => ({
          label: `$(mic) ${d.name}`,
          description: `ID: ${d.id}`,
          deviceValue: d.id
        })),
        {
          label: '$(mute) None (Code Only, No Audio)',
          description: 'Disable microphone capture',
          disableAudio: true
        }
      ];

      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: `Current device: ${config.recordAudio ? config.audioDevice : 'None (Code Only)'}`
      });

      if (!picked) {
        return;
      }

      const deviceTarget =
        cfg.inspect('audioDevice')?.workspaceValue !== undefined
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global;
      const audioTarget =
        cfg.inspect('recordAudio')?.workspaceValue !== undefined
          ? vscode.ConfigurationTarget.Workspace
          : vscode.ConfigurationTarget.Global;

      if (picked.disableAudio) {
        await cfg.update('recordAudio', false, audioTarget);
        void vscode.window.showInformationMessage('ScreenFrames audio recording disabled (Code Only).');
      } else if (picked.deviceValue !== undefined) {
        await cfg.update('recordAudio', true, audioTarget);
        await cfg.update('audioDevice', picked.deviceValue, deviceTarget);
        void vscode.window.showInformationMessage(
          `ScreenFrames microphone set to: ${picked.label.replace('$(mic) ', '')}`
        );
      }
    }),
    vscode.commands.registerCommand('screenframes.openPreview', async (target?: unknown) => {
      const resolved = await resolveTargetRecording(target, getEffectiveOutputDir(context));
      if (!resolved) {
        return;
      }
      try {
        await PreviewPanelManager.openOrReveal(context.extensionUri, resolved.recordingDir, () =>
          treeProvider.refresh()
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`Unable to open recording preview: ${message}`);
      }
    }),
    vscode.commands.registerCommand('screenframes.exportDiffFrames', async (target?: unknown) => {
      const resolved = await resolveTargetRecording(target, getEffectiveOutputDir(context));
      if (!resolved) {
        return;
      }
      try {
        const recording = await loadRecording(resolved.recordingJsonPath);
        const config = getConfig();
        const framesDoc = buildDiffFrames(recording, {
          idleGapMs: config.diffFrameIdleGapMs
        });
        const framesPath = await writeDiffFramesAtomic(resolved.recordingDir, framesDoc);
        PreviewPanelManager.notifyDiffFramesUpdated(resolved.recordingDir, framesDoc);
        treeProvider.refresh();

        const choice = await vscode.window.showInformationMessage(
          `Exported ${framesDoc.frames.length} diff frames to ${framesPath}.`,
          'Open frames.json'
        );
        if (choice === 'Open frames.json') {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(framesPath));
          await vscode.window.showTextDocument(doc, { preview: false });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`Failed to export diff frames: ${message}`);
      }
    }),
    vscode.commands.registerCommand('screenframes.openRecordingJson', async (target?: unknown) => {
      const resolved = await resolveTargetRecording(target, getEffectiveOutputDir(context));
      if (!resolved) {
        return;
      }
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved.recordingJsonPath));
      await vscode.window.showTextDocument(doc, { preview: false });
    }),
    vscode.commands.registerCommand('screenframes.openRecordingsFolder', async () => {
      const outputDir = getEffectiveOutputDir(context);
      await fs.mkdir(outputDir, { recursive: true });
      await vscode.env.openExternal(vscode.Uri.file(outputDir));
    }),
    vscode.commands.registerCommand('screenframes.revealRecording', async (target?: unknown) => {
      const resolved = await resolveTargetRecording(target, getEffectiveOutputDir(context));
      if (!resolved) {
        return;
      }
      await vscode.commands.executeCommand(
        'revealFileInOS',
        vscode.Uri.file(resolved.recordingJsonPath)
      );
    }),
    vscode.commands.registerCommand('screenframes.deleteRecording', async (target?: unknown) => {
      const resolved = await resolveTargetRecording(target, getEffectiveOutputDir(context));
      if (!resolved) {
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        `Delete ScreenFrames recording "${resolved.title}"? This removes the recording folder and audio file from disk.`,
        { modal: true },
        'Delete'
      );
      if (confirm !== 'Delete') {
        return;
      }
      await deleteRecording(resolved.recordingDir);
      treeProvider.refresh();
    }),
    vscode.commands.registerCommand('screenframes.refreshRecordings', () => {
      treeProvider.refresh();
    })
  );
}

export function deactivate(): void {
  if (statusTimer) {
    clearInterval(statusTimer);
    statusTimer = undefined;
  }
  sessionRecorder?.dispose();
  sessionRecorder = undefined;
}
