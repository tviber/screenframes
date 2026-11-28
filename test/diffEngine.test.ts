import { describe, expect, it } from 'vitest';
import {
  buildDiffFrames,
  formatFrameUnifiedDiff,
  getFramePreviousContent
} from '../src/core/diffEngine';
import { mapLanguageIdToHljs } from '../src/core/languageMap';
import { SCHEMA_VERSION, type RecordingDocument } from '../src/core/types';

function makeBaseRecording(): RecordingDocument {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: 'diff-test',
    title: 'demo.tsx',
    createdAt: '2026-11-24T08:00:00.000Z',
    durationMs: 4000,
    recordingScope: 'visited',
    editor: {
      name: 'Visual Studio Code',
      version: '1.90.0',
      extensionVersion: '0.0.1',
      platform: 'darwin'
    },
    initialActiveFileId: 'file-1',
    files: {
      'file-1': {
        fileId: 'file-1',
        path: 'src/demo.tsx',
        uri: 'file:///repo/src/demo.tsx',
        languageId: 'typescriptreact',
        hljsLanguage: mapLanguageIdToHljs('typescriptreact', 'src/demo.tsx'),
        eol: '\n',
        capturedAtMs: 0,
        initialContent: 'const a = 1;\nconst b = 2;\n',
        initialSha256: 's1',
        initialLineCount: 3
      },
      'file-2': {
        fileId: 'file-2',
        path: 'notes.md',
        uri: 'file:///repo/notes.md',
        languageId: 'markdown',
        hljsLanguage: mapLanguageIdToHljs('markdown', 'notes.md'),
        eol: '\n',
        capturedAtMs: 2500,
        initialContent: '# Notes\n',
        initialSha256: 's2',
        initialLineCount: 2
      }
    },
    markers: [{ t: 2200, label: 'Done editing tsx', fileId: 'file-1', line: 1 }],
    events: [
      // Burst 1: t=100 and t=300 (gap 200ms < 800ms -> coalesced)
      // Modify line 2 ("const b = 2;" -> "const b = 20;") and add line 3 ("const c = 3;")
      {
        seq: 0,
        t: 100,
        type: 'doc.change',
        fileId: 'file-1',
        changes: [
          {
            range: { start: { line: 1, character: 10 }, end: { line: 1, character: 11 } },
            rangeOffset: 23,
            rangeLength: 1,
            text: '20'
          }
        ]
      },
      {
        seq: 1,
        t: 300,
        type: 'doc.change',
        fileId: 'file-1',
        changes: [
          {
            range: { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } },
            rangeOffset: 27,
            rangeLength: 0,
            text: 'const c = 3;\n'
          }
        ]
      },
      // Burst 2: t=1500 (gap 1200ms >= 800ms -> splits frame at t=300!)
      {
        seq: 2,
        t: 1500,
        type: 'doc.change',
        fileId: 'file-1',
        changes: [
          {
            range: { start: { line: 3, character: 0 }, end: { line: 3, character: 0 } },
            rangeOffset: 40,
            rangeLength: 0,
            text: 'const d = 4;\n'
          }
        ]
      },
      // Save shortly after (gap 200ms < 800ms -> becomes 'save' frame at t=1700)
      {
        seq: 3,
        t: 1700,
        type: 'doc.save',
        fileId: 'file-1'
      },
      // Marker at t=2200
      {
        seq: 4,
        t: 2200,
        type: 'marker',
        label: 'Done editing tsx',
        fileId: 'file-1',
        line: 1
      },
      // File switch at t=2500
      {
        seq: 5,
        t: 2500,
        type: 'editor.active',
        fileId: 'file-2'
      },
      // Edit in file-2 at t=3000 (flushed at end of recording)
      {
        seq: 6,
        t: 3000,
        type: 'doc.change',
        fileId: 'file-2',
        changes: [
          {
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
            rangeOffset: 8,
            rangeLength: 0,
            text: '- point 1\n'
          }
        ]
      }
    ],
    stats: {
      eventCount: 7,
      changeEventCount: 4,
      fileCount: 2,
      markerCount: 1,
      verifiedReplay: true
    }
  };
}

describe('diffEngine and languageMap', () => {
  it('maps VS Code languageIds and filenames to highlight.js aliases', () => {
    expect(mapLanguageIdToHljs('typescriptreact', 'App.tsx')).toBe('typescript');
    expect(mapLanguageIdToHljs('markdown', 'README.md')).toBe('markdown');
    expect(mapLanguageIdToHljs('shellscript', 'build.sh')).toBe('bash');
    expect(mapLanguageIdToHljs('html', 'index.html')).toBe('xml');
    expect(mapLanguageIdToHljs('plaintext', 'script.py')).toBe('python');
    expect(mapLanguageIdToHljs('plaintext', 'Dockerfile')).toBe('dockerfile');
  });

  it('coalesces edits within idleGapMs and emits frames on pauses, saves, markers, and file switches', () => {
    const rec = makeBaseRecording();
    const doc = buildDiffFrames(rec, { idleGapMs: 800 });

    expect(doc.frames.map((f) => [f.t, f.reason, f.fileId])).toEqual([
      [0, 'initial', 'file-1'],
      [300, 'edit', 'file-1'],
      [1700, 'save', 'file-1'],
      [2200, 'marker', 'file-1'],
      [2500, 'file-switch', 'file-2'],
      [3000, 'edit', 'file-2']
    ]);

    // Check timing continuity
    expect(doc.frames[0].endT).toBe(300);
    expect(doc.frames[0].durationMs).toBe(300);
    expect(doc.frames[5].endT).toBe(4000);
    expect(doc.frames[5].durationMs).toBe(1000);

    // Frame 0 (initial): all lines are context, nothing marked added/modified
    expect(doc.frames[0].changedLineNumbers).toEqual({ added: [], modified: [] });
    expect(doc.frames[0].lines.every((l) => l.type === 'context')).toBe(true);

    // Frame 1 (t=300): line 2 modified (replaced "const b = 2;" -> "const b = 20;"), line 3 added ("const c = 3;")
    const f1 = doc.frames[1];
    expect(f1.hljsLanguage).toBe('typescript');
    expect(f1.removedLineCount).toBe(1);
    expect(f1.changedLineNumbers.modified).toEqual([2]);
    expect(f1.changedLineNumbers.added).toEqual([3]);
    expect(getFramePreviousContent(f1)).toBe('const a = 1;\nconst b = 2;\n');
    const unified = formatFrameUnifiedDiff(f1);
    expect(unified).toContain('-const b = 2;');
    expect(unified).toContain('+const b = 20;');
    expect(unified).toContain('+const c = 3;');

    // Frame 2 (save at t=1700): pure insertion of line 4
    const f2 = doc.frames[2];
    expect(f2.changedLineNumbers.modified).toEqual([]);
    expect(f2.changedLineNumbers.added).toEqual([4]);
    expect(f2.removedLineCount).toBe(0);

    // Frame 3 (marker)
    expect(doc.frames[3].markerLabel).toBe('Done editing tsx');

    // Frame 4 (file-switch to markdown): context only vs initialContent
    expect(doc.frames[4].hljsLanguage).toBe('markdown');
    expect(doc.frames[4].changedLineNumbers).toEqual({ added: [], modified: [] });

    // Frame 5 (markdown edit)
    expect(doc.frames[5].changedLineNumbers.added).toEqual([2]);
  });
});
