import * as path from 'node:path';
import type { RecordingSelection } from '../core/types';

export const ALLOWED_DOCUMENT_SCHEMES = new Set([
  'file',
  'untitled',
  'vscode-remote',
  'vscode-vfs'
]);

export const BLOCKED_DOCUMENT_SCHEMES = new Set([
  'output',
  'debug',
  'git',
  'gitfs',
  'vscode',
  'vscode-userdata',
  'comment',
  'search-editor',
  'walkThroughSnippet',
  'vscode-terminal',
  'vscode-notebook-cell',
  'vscode-settings',
  'webview-panel',
  'private'
]);

export interface ShouldTrackDocumentParams {
  scheme: string;
  fsPath: string;
  uriString?: string;
  outputDirFsPath?: string;
  recordingScope: 'visited' | 'activeFileOnly';
  trackedFileIds?: ReadonlySet<string>;
  fileId?: string;
  selection?: RecordingSelection;
}

/**
 * Checks whether `targetPath` is the same as or located inside `dirPath`.
 */
export function isInsideDirectory(targetPath: string, dirPath: string): boolean {
  if (!targetPath || !dirPath) {
    return false;
  }
  const resolvedTarget = path.resolve(targetPath);
  const resolvedDir = path.resolve(dirPath);
  const rel = path.relative(resolvedDir, resolvedTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Pure filter deciding whether a VS Code TextDocument should be recorded.
 */
export function shouldTrackDocument(params: ShouldTrackDocumentParams): boolean {
  const scheme = (params.scheme || '').toLowerCase();
  if (BLOCKED_DOCUMENT_SCHEMES.has(scheme) || !ALLOWED_DOCUMENT_SCHEMES.has(scheme)) {
    return false;
  }

  if (scheme !== 'untitled' && params.fsPath && params.outputDirFsPath) {
    if (isInsideDirectory(params.fsPath, params.outputDirFsPath)) {
      return false;
    }
  }

  if (params.selection) {
    if (!params.uriString) return false;
    if (params.selection.kind === 'files') {
      return params.selection.fileUris.includes(params.uriString);
    }
    // Compare URI authorities as well as paths: remote roots can share the same fsPath.
    const root = new URL(params.selection.workspaceUri);
    const document = new URL(params.uriString);
    const rootPath = decodeURIComponent(root.pathname).replace(/\/$/, '');
    const documentPath = decodeURIComponent(document.pathname);
    return root.protocol === document.protocol && root.host === document.host &&
      (documentPath === rootPath || documentPath.startsWith(`${rootPath}/`));
  }

  if (
    params.recordingScope === 'activeFileOnly' &&
    params.trackedFileIds &&
    params.fileId !== undefined
  ) {
    if (!params.trackedFileIds.has(params.fileId)) {
      return false;
    }
  }

  return true;
}

/**
 * Normalizes a document path to POSIX slashes, preferring workspace-relative paths.
 */
export function toRecordedPath(
  uriString: string,
  fsPath: string,
  workspaceRoot?: string
): string {
  if (uriString.startsWith('untitled:')) {
    return uriString;
  }

  if (workspaceRoot && fsPath) {
    const resolvedRoot = path.resolve(workspaceRoot);
    const resolvedFile = path.resolve(fsPath);
    const rel = path.relative(resolvedRoot, resolvedFile);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  }

  if (fsPath) {
    return fsPath.replace(/\\/g, '/');
  }

  return uriString;
}
