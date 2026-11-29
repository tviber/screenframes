import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildDiffFrames,
  formatFrameUnifiedDiff,
  getFramePreviousContent,
  highlightLinesHtml,
  RecordingReplayer,
  verifyRecordingReplay,
  type RecordingDocument
} from '../src/core';

async function loadFixture(): Promise<RecordingDocument> {
  const fixturePath = path.resolve(__dirname, 'fixtures', 'realistic-walkthrough.json');
  return JSON.parse(await fs.readFile(fixturePath, 'utf8')) as RecordingDocument;
}

describe('realistic walkthrough fixture regression', () => {
  it('replays UTF-16 CJK + emoji edits, undo, and multi-file switches deterministically', async () => {
    const recording = await loadFixture();
    const expectedFinals = {
      'file-1': 'export function greet(name: string) {\n  return `你好 👋, ${name}`;\n}\n',
      'file-2': '# Demo\n\n支持中文与多文件讲解。\n'
    };

    expect(verifyRecordingReplay(recording, expectedFinals)).toEqual({
      ok: true,
      mismatches: []
    });

    const replayer = new RecordingReplayer(recording);

    // Mid-edit before undo still has the temporary "!"
    const beforeUndo = replayer.getStateAt(1500);
    expect(beforeUndo.activeFileId).toBe('file-1');
    expect(beforeUndo.files['file-1'].content).toContain('你好 👋!, ${name}');
    expect(beforeUndo.files['file-2'].isOpen).toBe(false);

    // After marker and file switch
    const atEnd = replayer.getStateAt(7000);
    expect(atEnd.activeFileId).toBe('file-2');
    expect(atEnd.lastMarker?.label).toBe('添加中文与 Emoji 支持');
    expect(atEnd.files['file-1'].content).toBe(expectedFinals['file-1']);
    expect(atEnd.files['file-2'].content).toBe(expectedFinals['file-2']);
  });

  it('builds lean diff frames and derives previousContent, unified diff, and hljs lines on demand', async () => {
    const recording = await loadFixture();
    const framesDoc = buildDiffFrames(recording, { idleGapMs: 800 });

    expect(framesDoc.frames.map((f) => f.reason)).toEqual([
      'initial',
      'edit',
      'edit',
      'marker',
      'save',
      'file-switch',
      'edit'
    ]);

    const firstEdit = framesDoc.frames[1];
    expect(firstEdit.changedLineNumbers.modified).toEqual([2]);
    expect(getFramePreviousContent(firstEdit)).toBe(recording.files['file-1'].initialContent);
    expect(formatFrameUnifiedDiff(firstEdit)).toContain('+  return `你好 👋!, ${name}`;');

    // Ensure syntax highlighting preserves line count cleanly
    const highlighted = highlightLinesHtml(firstEdit.content, firstEdit.hljsLanguage);
    expect(highlighted.length).toBe(4);
  });
});
