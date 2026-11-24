import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getConfig } from '../config';
import { buildDiffFrames } from '../core/diffEngine';
import type { DiffFramesDocument, RecordingDocument } from '../core/types';
import {
  loadDiffFramesIfExists,
  loadRecording,
  writeDiffFramesAtomic
} from '../storage/recordingStore';

interface WebviewIncomingMessage {
  type: 'ready' | 'exportDiffFrames' | 'openRecordingJson' | 'revealInFolder';
}

export class PreviewPanelManager {
  private static readonly panels = new Map<string, vscode.WebviewPanel>();
  private static readonly diffLoaders = new Map<
    string,
    (framesDoc: DiffFramesDocument) => void
  >();

  static async openOrReveal(
    extensionUri: vscode.Uri,
    recordingDir: string,
    onDidExportFrames?: () => void
  ): Promise<void> {
    const normalizedDir = path.resolve(recordingDir);
    const existing = PreviewPanelManager.panels.get(normalizedDir);
    if (existing) {
      existing.reveal(vscode.ViewColumn.One);
      return;
    }

    const recordingJsonPath = path.join(normalizedDir, 'recording.json');
    const recording = await loadRecording(recordingJsonPath);
    const config = getConfig();
    const savedFrames = await loadDiffFramesIfExists(normalizedDir);
    const initialFrames =
      savedFrames ??
      buildDiffFrames(recording, {
        idleGapMs: config.diffFrameIdleGapMs
      });

    const panel = vscode.window.createWebviewPanel(
      'screenframes.preview',
      `Preview: ${recording.title}`,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(extensionUri, 'dist', 'webview'),
          vscode.Uri.file(normalizedDir)
        ]
      }
    );

    PreviewPanelManager.panels.set(normalizedDir, panel);
    PreviewPanelManager.diffLoaders.set(normalizedDir, (framesDoc) => {
      void panel.webview.postMessage({
        type: 'diffFramesUpdated',
        diffFrames: framesDoc
      });
    });

    panel.onDidDispose(() => {
      PreviewPanelManager.panels.delete(normalizedDir);
      PreviewPanelManager.diffLoaders.delete(normalizedDir);
    });

    let currentRecording: RecordingDocument = recording;
    let currentDiffFrames: DiffFramesDocument = initialFrames;

    panel.webview.html = getWebviewHtml(panel.webview, extensionUri, currentRecording.title);

    panel.webview.onDidReceiveMessage(async (msg: WebviewIncomingMessage) => {
      switch (msg?.type) {
        case 'ready': {
          const freshAudioSrc = await resolveAudioWebviewUri(
            panel.webview,
            normalizedDir,
            currentRecording
          );
          await panel.webview.postMessage({
            type: 'load',
            recording: currentRecording,
            diffFrames: currentDiffFrames,
            audioSrc: freshAudioSrc
          });
          break;
        }
        case 'exportDiffFrames': {
          try {
            currentRecording = await loadRecording(recordingJsonPath);
            const cfg = getConfig();
            currentDiffFrames = buildDiffFrames(currentRecording, {
              idleGapMs: cfg.diffFrameIdleGapMs
            });
            const framesPath = await writeDiffFramesAtomic(normalizedDir, currentDiffFrames);
            onDidExportFrames?.();
            await panel.webview.postMessage({
              type: 'diffFramesUpdated',
              diffFrames: currentDiffFrames
            });
            void vscode.window.showInformationMessage(
              `Exported ${currentDiffFrames.frames.length} diff frames to ${path.basename(framesPath)}.`
            );
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            void vscode.window.showErrorMessage(`Failed to export diff frames: ${message}`);
          }
          break;
        }
        case 'openRecordingJson': {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(recordingJsonPath));
          await vscode.window.showTextDocument(doc, { preview: false });
          break;
        }
        case 'revealInFolder': {
          await vscode.commands.executeCommand(
            'revealFileInOS',
            vscode.Uri.file(recordingJsonPath)
          );
          break;
        }
      }
    });
  }

  static notifyDiffFramesUpdated(recordingDir: string, framesDoc: DiffFramesDocument): void {
    const updater = PreviewPanelManager.diffLoaders.get(path.resolve(recordingDir));
    updater?.(framesDoc);
  }
}

async function resolveAudioWebviewUri(
  webview: vscode.Webview,
  recordingDir: string,
  recording: RecordingDocument
): Promise<string | undefined> {
  if (!recording.audio?.file) {
    return undefined;
  }
  const audioPath = path.join(recordingDir, recording.audio.file);
  try {
    await fs.access(audioPath);
    return webview.asWebviewUri(vscode.Uri.file(audioPath)).toString();
  } catch {
    return undefined;
  }
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  title: string
): string {
  const nonce = randomBytes(16).toString('base64');
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'player.js')
  );
  const stylesUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'dist', 'webview', 'styles.css')
  );

  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data:`,
    `media-src ${webview.cspSource}`,
    `style-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <title>ScreenFrames - ${escapeHtml(title)}</title>
  <link rel="stylesheet" href="${stylesUri}" />
</head>
<body>
  <div id="app" class="sf-app">
    <div class="sf-loading">Loading recording...</div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
