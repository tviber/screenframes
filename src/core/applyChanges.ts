import type { Position, TextChange } from './types';

/**
 * Applies a single VS Code-style TextChange (UTF-16 offset + length) to a document string.
 */
export function applyTextChange(content: string, change: TextChange): string {
  const { rangeOffset, rangeLength, text } = change;
  if (rangeOffset < 0 || rangeLength < 0 || rangeOffset + rangeLength > content.length) {
    throw new RangeError(
      `Invalid TextChange bounds: offset=${rangeOffset}, length=${rangeLength}, contentLength=${content.length}`
    );
  }
  return content.slice(0, rangeOffset) + text + content.slice(rangeOffset + rangeLength);
}

/**
 * Applies an array of TextChanges sequentially in array order, matching VS Code's
 * TextDocumentChangeEvent.contentChanges semantics.
 */
export function applyTextChanges(content: string, changes: readonly TextChange[]): string {
  let result = content;
  for (const change of changes) {
    result = applyTextChange(result, change);
  }
  return result;
}

/**
 * Computes the 0-based end Position ({ line, character }) of a document string.
 * Handles both LF (\n) and CRLF (\r\n).
 */
export function getEndPosition(content: string): Position {
  if (content.length === 0) {
    return { line: 0, character: 0 };
  }

  let line = 0;
  let lastNewlineIndex = -1;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10 /* \n */) {
      line++;
      lastNewlineIndex = i;
    }
  }

  const character = lastNewlineIndex === -1 ? content.length : content.length - (lastNewlineIndex + 1);
  return { line, character };
}

/**
 * Counts document lines following VS Code TextDocument.lineCount semantics
 * (empty string has 1 line; trailing newline adds an empty line).
 */
export function countLines(content: string): number {
  let lines = 1;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 10 /* \n */) {
      lines++;
    }
  }
  return lines;
}

/**
 * Creates a single full-document replacement TextChange from prevContent to nextContent.
 */
export function createFullReplacementChange(prevContent: string, nextContent: string): TextChange {
  return {
    range: {
      start: { line: 0, character: 0 },
      end: getEndPosition(prevContent)
    },
    rangeOffset: 0,
    rangeLength: prevContent.length,
    text: nextContent
  };
}
