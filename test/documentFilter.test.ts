import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isInsideDirectory,
  shouldTrackDocument,
  toRecordedPath
} from '../src/recorder/documentFilter';

describe('documentFilter', () => {
  const workspaceRoot = path.resolve('/Users/dev/project');
  const outputDir = path.join(workspaceRoot, '.screenframes');

  it('allows file, untitled, vscode-remote, and vscode-vfs schemes', () => {
    for (const scheme of ['file', 'untitled', 'vscode-remote', 'vscode-vfs']) {
      expect(
        shouldTrackDocument({
          scheme,
          fsPath: scheme === 'file' ? path.join(workspaceRoot, 'src/index.ts') : '',
          outputDirFsPath: outputDir,
          recordingScope: 'visited'
        })
      ).toBe(true);
    }
  });

  it('blocks output, git, debug, vscode-userdata, and internal schemes', () => {
    for (const scheme of [
      'output',
      'git',
      'gitfs',
      'debug',
      'vscode',
      'vscode-userdata',
      'search-editor',
      'comment'
    ]) {
      expect(
        shouldTrackDocument({
          scheme,
          fsPath: '',
          outputDirFsPath: outputDir,
          recordingScope: 'visited'
        })
      ).toBe(false);
    }
  });

  it('excludes files located inside the .screenframes output directory', () => {
    expect(isInsideDirectory(path.join(outputDir, 'rec1', 'recording.json'), outputDir)).toBe(true);
    expect(isInsideDirectory(path.join(workspaceRoot, 'src/app.ts'), outputDir)).toBe(false);

    expect(
      shouldTrackDocument({
        scheme: 'file',
        fsPath: path.join(outputDir, '20261124/recording.json'),
        outputDirFsPath: outputDir,
        recordingScope: 'visited'
      })
    ).toBe(false);
  });

  it('enforces activeFileOnly vs visited scope', () => {
    const tracked = new Set(['file-1']);
    expect(
      shouldTrackDocument({
        scheme: 'file',
        fsPath: path.join(workspaceRoot, 'src/other.ts'),
        outputDirFsPath: outputDir,
        recordingScope: 'activeFileOnly',
        trackedFileIds: tracked,
        fileId: 'file-2'
      })
    ).toBe(false);

    expect(
      shouldTrackDocument({
        scheme: 'file',
        fsPath: path.join(workspaceRoot, 'src/main.ts'),
        outputDirFsPath: outputDir,
        recordingScope: 'activeFileOnly',
        trackedFileIds: tracked,
        fileId: 'file-1'
      })
    ).toBe(true);

    expect(
      shouldTrackDocument({
        scheme: 'file',
        fsPath: path.join(workspaceRoot, 'src/other.ts'),
        outputDirFsPath: outputDir,
        recordingScope: 'visited',
        trackedFileIds: tracked,
        fileId: 'file-2'
      })
    ).toBe(true);
  });

  it('normalizes recorded paths with POSIX slashes and workspace-relative paths', () => {
    expect(
      toRecordedPath(
        'file:///Users/dev/project/src/utils/a.ts',
        path.join(workspaceRoot, 'src', 'utils', 'a.ts'),
        workspaceRoot
      )
    ).toBe('src/utils/a.ts');

    expect(toRecordedPath('untitled:Untitled-1', '', workspaceRoot)).toBe('untitled:Untitled-1');

    expect(
      toRecordedPath('file:///external/notes.md', '/external/notes.md', workspaceRoot)
    ).toBe('/external/notes.md');
  });
});
