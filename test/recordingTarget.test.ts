import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { pathToFileURL } from 'node:url';
import type * as vscode from 'vscode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizePickedFile, pickRecordingTarget } from '../src/recorder/recordingTarget';

const host = vi.hoisted(() => ({
  folders: [] as vscode.WorkspaceFolder[],
  documents: [] as vscode.TextDocument[],
  quickPick: vi.fn(), openDialog: vi.fn()
}));

function uri(filename: string): vscode.Uri {
  return { scheme: 'file', fsPath: filename, toString: () => pathToFileURL(filename).toString() } as vscode.Uri;
}

vi.mock('vscode', () => ({
  Uri: { joinPath: (root: vscode.Uri, ...parts: string[]) => uri(path.join(root.fsPath, ...parts)) },
  workspace: {
    get workspaceFolders() { return host.folders; },
    get textDocuments() { return host.documents; },
    getWorkspaceFolder: (file: vscode.Uri) => host.folders.find((folder) => file.fsPath.startsWith(`${folder.uri.fsPath}/`)),
    asRelativePath: (file: vscode.Uri) => file.fsPath
  },
  window: { showQuickPick: host.quickPick, showOpenDialog: host.openDialog, showInformationMessage: vi.fn() }
}));

let directory: string | undefined;
afterEach(async () => {
  host.folders = [];
  host.documents = [];
  vi.resetAllMocks();
  if (directory) await fs.rm(directory, { recursive: true, force: true });
});

describe('recording scope picker', () => {
  it('normalizes native dialog real paths to the editor and workspace URIs', async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'screenframes-path-'));
    const real = path.join(directory, 'real');
    const alias = path.join(directory, 'alias');
    await fs.mkdir(real);
    await fs.writeFile(path.join(real, 'a.ts'), 'a');
    await fs.writeFile(path.join(real, 'b.ts'), 'b');
    await fs.symlink(real, alias, 'junction');
    const a = uri(path.join(alias, 'a.ts'));
    host.documents = [{ uri: a } as vscode.TextDocument];
    host.folders = [{ name: 'workspace', uri: uri(alias), index: 0 }];
    expect((await normalizePickedFile(uri(path.join(real, 'a.ts')))).toString()).toBe(a.toString());
    expect((await normalizePickedFile(uri(path.join(real, 'b.ts')))).fsPath).toBe(path.join(alias, 'b.ts'));
    host.quickPick.mockResolvedValueOnce({ scopeKind: 'multiple' });
    host.openDialog.mockResolvedValueOnce([uri(path.join(real, 'a.ts')), uri(path.join(real, 'b.ts')), a]);
    const target = await pickRecordingTarget();
    expect(host.openDialog.mock.calls[0][0].canSelectMany).toBe(true);
    expect(target?.files).toHaveLength(2);
    expect(target?.folder?.name).toBe('workspace');
    expect(target?.selection).toEqual({ kind: 'files', fileUris: [a.toString(), uri(path.join(alias, 'b.ts')).toString()] });
  });

  it('returns no selection when canceled and limits the single-file dialog', async () => {
    host.quickPick.mockResolvedValueOnce(undefined);
    expect(await pickRecordingTarget()).toBeUndefined();
    expect(host.openDialog).not.toHaveBeenCalled();
    host.quickPick.mockResolvedValueOnce({ scopeKind: 'single' });
    host.openDialog.mockResolvedValueOnce(undefined);
    expect(await pickRecordingTarget()).toBeUndefined();
    expect(host.openDialog.mock.calls[0][0].canSelectMany).toBe(false);
  });

  it('allows choosing a specific root in a multi-root workspace', async () => {
    const folder = { name: 'second', uri: uri('/work/second'), index: 1 };
    host.folders = [{ name: 'first', uri: uri('/work/first'), index: 0 }, folder];
    host.quickPick.mockResolvedValueOnce({ scopeKind: 'workspace' }).mockResolvedValueOnce({ folder });
    expect((await pickRecordingTarget())?.selection).toEqual({ kind: 'workspace', workspaceUri: folder.uri.toString() });
  });
});
