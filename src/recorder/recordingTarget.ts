import * as vscode from 'vscode';
import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { RecordingSelection } from '../core/types';
import { isInsideDirectory } from './documentFilter';

export interface RecordingTarget {
  selection: RecordingSelection;
  label: string;
  folder?: vscode.WorkspaceFolder;
  files: readonly vscode.Uri[];
}

/** Native dialogs may return a real path while VS Code opened a symlinked workspace. */
export async function normalizePickedFile(uri: vscode.Uri): Promise<vscode.Uri> {
  if (uri.scheme !== 'file') return uri;
  const resolve = (filename: string) => realpath(filename).catch(() => filename);
  const actual = await resolve(uri.fsPath);
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.uri.scheme === 'file' && await resolve(doc.uri.fsPath) === actual) return doc.uri;
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== 'file') continue;
    const root = await resolve(folder.uri.fsPath);
    if (isInsideDirectory(actual, root)) {
      return vscode.Uri.joinPath(folder.uri, ...path.relative(root, actual).split(path.sep));
    }
  }
  return uri;
}

/** Uses native pickers so keyboard navigation, themes and multi-root workspaces work naturally. */
export async function pickRecordingTarget(): Promise<RecordingTarget | undefined> {
  const choice = await vscode.window.showQuickPick([
    { label: '$(root-folder) Workspace', description: 'Files visited or edited in one workspace folder', scopeKind: 'workspace' },
    { label: '$(file-code) Single File', description: 'Choose one file to record', scopeKind: 'single' },
    { label: '$(files) Multiple Files', description: 'Choose a fixed set of files to record', scopeKind: 'multiple' }
  ], { title: 'ScreenFrames · Recording Scope', placeHolder: 'What would you like to record?', ignoreFocusOut: true });
  if (!choice) return undefined;

  if (choice.scopeKind === 'workspace') {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (!folders.length) {
      void vscode.window.showInformationMessage('Open a workspace folder first, or choose Single File / Multiple Files.');
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(folders.map((folder) => ({
      label: folder.name, description: folder.uri.fsPath, folder
    })), { title: 'ScreenFrames · Workspace', placeHolder: 'Select the workspace folder to record' });
    if (!picked) return undefined;
    return {
      selection: { kind: 'workspace', workspaceUri: picked.folder.uri.toString() },
      label: picked.folder.name,
      folder: picked.folder,
      files: []
    };
  }

  const pickedFiles = await vscode.window.showOpenDialog({
    title: choice.scopeKind === 'single' ? 'ScreenFrames · Select File' : 'ScreenFrames · Select Files',
    openLabel: 'Select for Recording',
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: choice.scopeKind === 'multiple',
    defaultUri: vscode.window.activeTextEditor?.document.uri ?? vscode.workspace.workspaceFolders?.[0]?.uri
  });
  if (!pickedFiles?.length) return undefined;
  const normalized = await Promise.all(pickedFiles.map(normalizePickedFile));
  const files = [...new Map(normalized.map((uri) => [uri.toString(), uri])).values()];
  return {
    selection: { kind: 'files', fileUris: [...new Set(files.map((uri) => uri.toString()))] },
    label: files.length === 1 ? vscode.workspace.asRelativePath(files[0]) : `${files.length} files`,
    folder: vscode.workspace.getWorkspaceFolder(files[0]),
    files
  };
}
