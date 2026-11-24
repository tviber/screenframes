import { describe, expect, it } from 'vitest';
import {
  RecordingReplayer,
  replayToEnd,
  verifyRecordingReplay
} from '../src/core/replayer';
import { SCHEMA_VERSION, type RecordingDocument } from '../src/core/types';

function makeRecording(): RecordingDocument {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: 'rec-1',
    title: 'app.ts',
    createdAt: '2026-11-24T08:00:00.000Z',
    durationMs: 3000,
    recordingScope: 'visited',
    editor: {
      name: 'Visual Studio Code',
      version: '1.90.0',
      extensionVersion: '0.1.0',
      platform: 'darwin'
    },
    initialActiveFileId: 'file-1',
    files: {
      'file-1': {
        fileId: 'file-1',
        path: 'src/app.ts',
        uri: 'file:///repo/src/app.ts',
        languageId: 'typescript',
        hljsLanguage: 'typescript',
        eol: '\n',
        capturedAtMs: 0,
        initialContent: 'const a = 1;\n',
        initialSha256: 'hash1',
        initialLineCount: 2
      },
      'file-2': {
        fileId: 'file-2',
        path: 'README.md',
        uri: 'file:///repo/README.md',
        languageId: 'markdown',
        hljsLanguage: 'markdown',
        eol: '\n',
        capturedAtMs: 1200,
        initialContent: '# Title\n',
        initialSha256: 'hash2',
        initialLineCount: 2
      }
    },
    markers: [{ t: 1500, label: 'Explain README', fileId: 'file-2', line: 1 }],
    events: [
      {
        seq: 0,
        t: 0,
        type: 'editor.selection',
        fileId: 'file-1',
        selections: [{ anchor: { line: 0, character: 10 }, active: { line: 0, character: 10 } }]
      },
      {
        seq: 1,
        t: 500,
        type: 'doc.change',
        fileId: 'file-1',
        changes: [
          {
            range: { start: { line: 0, character: 10 }, end: { line: 0, character: 11 } },
            rangeOffset: 10,
            rangeLength: 1,
            text: '42'
          }
        ]
      },
      {
        seq: 2,
        t: 1200,
        type: 'doc.open',
        fileId: 'file-2'
      },
      {
        seq: 3,
        t: 1200,
        type: 'editor.active',
        fileId: 'file-2'
      },
      {
        seq: 4,
        t: 1250,
        type: 'editor.viewport',
        fileId: 'file-2',
        visibleRanges: [{ startLine: 0, endLine: 20 }]
      },
      {
        seq: 5,
        t: 1500,
        type: 'marker',
        label: 'Explain README',
        fileId: 'file-2',
        line: 1
      },
      {
        seq: 6,
        t: 2000,
        type: 'doc.change',
        fileId: 'file-2',
        changes: [
          {
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
            rangeOffset: 8,
            rangeLength: 0,
            text: 'Hello docs\n'
          }
        ]
      }
    ],
    stats: {
      eventCount: 7,
      changeEventCount: 2,
      fileCount: 2,
      markerCount: 1,
      verifiedReplay: true
    }
  };
}

describe('RecordingReplayer', () => {
  it('replays states accurately across forward and backward scrubs', () => {
    const recording = makeRecording();
    const replayer = new RecordingReplayer(recording);

    const t0 = replayer.getStateAt(0);
    expect(t0.activeFileId).toBe('file-1');
    expect(t0.files['file-1'].isOpen).toBe(true);
    expect(t0.files['file-1'].content).toBe('const a = 1;\n');
    expect(t0.files['file-2'].isOpen).toBe(false);
    expect(t0.lastMarker).toBeUndefined();

    const t800 = replayer.getStateAt(800);
    expect(t800.files['file-1'].content).toBe('const a = 42;\n');
    expect(t800.activeFileId).toBe('file-1');

    const t2500 = replayer.getStateAt(2500);
    expect(t2500.activeFileId).toBe('file-2');
    expect(t2500.files['file-2'].isOpen).toBe(true);
    expect(t2500.files['file-2'].content).toBe('# Title\nHello docs\n');
    expect(t2500.files['file-2'].visibleRanges).toEqual([{ startLine: 0, endLine: 20 }]);
    expect(t2500.lastMarker?.label).toBe('Explain README');

    // Scrub backwards to t=300
    const t300 = replayer.getStateAt(300);
    expect(t300.activeFileId).toBe('file-1');
    expect(t300.files['file-1'].content).toBe('const a = 1;\n');
    expect(t300.files['file-2'].isOpen).toBe(false);
    expect(t300.lastMarker).toBeUndefined();
  });

  it('handles >200 events with checkpoints cleanly', () => {
    const rec = makeRecording();
    rec.events = [];
    let expected = 'const a = 1;\n';
    for (let i = 0; i < 450; i++) {
      const offset = expected.length;
      expected += 'x';
      rec.events.push({
        seq: i,
        t: i * 10,
        type: 'doc.change',
        fileId: 'file-1',
        changes: [
          {
            range: { start: { line: 1, character: i }, end: { line: 1, character: i } },
            rangeOffset: offset,
            rangeLength: 0,
            text: 'x'
          }
        ]
      });
    }
    rec.durationMs = 5000;

    const replayer = new RecordingReplayer(rec);
    expect(replayer.getStateAt(2500).files['file-1'].content).toBe(
      'const a = 1;\n' + 'x'.repeat(251)
    );
    expect(replayer.getStateAt(50).files['file-1'].content).toBe(
      'const a = 1;\n' + 'x'.repeat(6)
    );
    expect(replayToEnd(rec)['file-1']).toBe(expected);
  });

  it('verifies replay fidelity and detects mismatches', () => {
    const rec = makeRecording();
    const ok = verifyRecordingReplay(rec, {
      'file-1': 'const a = 42;\n',
      'file-2': '# Title\nHello docs\n'
    });
    expect(ok.ok).toBe(true);
    expect(ok.mismatches).toEqual([]);

    const bad = verifyRecordingReplay(rec, {
      'file-1': 'const a = 999;\n',
      'file-2': '# Title\nHello docs\n'
    });
    expect(bad.ok).toBe(false);
    expect(bad.mismatches.length).toBe(1);
  });
});
