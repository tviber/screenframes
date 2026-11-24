import { describe, expect, it } from 'vitest';
import {
  applyTextChange,
  applyTextChanges,
  countLines,
  createFullReplacementChange,
  getEndPosition
} from '../src/core/applyChanges';
import type { TextChange } from '../src/core/types';

function makeChange(offset: number, length: number, text: string): TextChange {
  return {
    range: {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 0 }
    },
    rangeOffset: offset,
    rangeLength: length,
    text
  };
}

describe('applyChanges', () => {
  it('supports insert, delete, and replace operations', () => {
    const base = 'const x = 1;';
    const inserted = applyTextChange(base, makeChange(6, 0, 'let '));
    expect(inserted).toBe('const let x = 1;');

    const replaced = applyTextChange(base, makeChange(0, 5, 'let'));
    expect(replaced).toBe('let x = 1;');

    const deleted = applyTextChange(replaced, makeChange(5, 4, ''));
    expect(deleted).toBe('let x;');
  });

  it('applies multi-cursor sequential edits in array order', () => {
    const base = 'foo();\nbar();\n';
    // Ordered bottom-to-top, as VS Code emits multi-cursor contentChanges
    const changes: TextChange[] = [
      makeChange(7, 3, 'baz'),
      makeChange(0, 3, 'qux')
    ];
    expect(applyTextChanges(base, changes)).toBe('qux();\nbaz();\n');
  });

  it('handles CRLF, Chinese characters, and surrogate-pair emojis using UTF-16 offsets', () => {
    const initial = '你好🎬\r\nworld';
    // '你好' (2) + '🎬' (2 UTF-16 code units) + '\r\n' (2) = offset 6 before 'world'
    const emojiLen = '🎬'.length;
    expect(emojiLen).toBe(2);

    const afterInsert = applyTextChange(initial, makeChange(4, 0, '🚀'));
    expect(afterInsert).toBe('你好🎬🚀\r\nworld');

    // Replace 'world' which is now at offset 8
    const afterReplace = applyTextChange(afterInsert, makeChange(8, 5, '世界'));
    expect(afterReplace).toBe('你好🎬🚀\r\n世界');
  });

  it('throws RangeError when change bounds are out of range', () => {
    expect(() => applyTextChange('abc', makeChange(-1, 1, 'x'))).toThrow(RangeError);
    expect(() => applyTextChange('abc', makeChange(2, 5, 'x'))).toThrow(RangeError);
  });

  it('computes getEndPosition and countLines accurately for LF and CRLF', () => {
    expect(getEndPosition('')).toEqual({ line: 0, character: 0 });
    expect(countLines('')).toBe(1);

    expect(getEndPosition('hello')).toEqual({ line: 0, character: 5 });
    expect(countLines('hello')).toBe(1);

    expect(getEndPosition('a\r\nbc\r\n')).toEqual({ line: 2, character: 0 });
    expect(countLines('a\r\nbc\r\n')).toBe(3);

    expect(getEndPosition('line1\nline2')).toEqual({ line: 1, character: 5 });
    expect(countLines('line1\nline2')).toBe(2);
  });

  it('builds a valid full-document replacement fallback change', () => {
    const prev = 'alpha\r\nbeta';
    const next = 'gamma\ndelta\nepsilon';
    const change = createFullReplacementChange(prev, next);
    expect(change.range.start).toEqual({ line: 0, character: 0 });
    expect(change.range.end).toEqual({ line: 1, character: 4 });
    expect(applyTextChange(prev, change)).toBe(next);
  });
});
