import { createTwoFilesPatch, diffLines } from 'diff';
import { applyTextChanges } from './applyChanges';
import {
  FRAMES_SCHEMA_VERSION,
  type DiffFrame,
  type DiffFrameReason,
  type DiffFramesDocument,
  type DiffLine,
  type LineRange,
  type RecordingDocument,
  type SelectionRange
} from './types';

export interface BuildDiffFramesOptions {
  idleGapMs?: number;
}

interface PendingEdit {
  fileId: string;
  lastEditT: number;
  selections: SelectionRange[];
  visibleRanges: LineRange[];
}

function splitChangeLines(value: string): string[] {
  const normalized = value.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function cloneSelections(selections: readonly SelectionRange[] | undefined): SelectionRange[] {
  if (!selections) {
    return [];
  }
  return selections.map((s) => ({
    anchor: { line: s.anchor.line, character: s.anchor.character },
    active: { line: s.active.line, character: s.active.character },
    ...(s.isReversed !== undefined ? { isReversed: s.isReversed } : {})
  }));
}

function cloneVisibleRanges(ranges: readonly LineRange[] | undefined): LineRange[] {
  if (!ranges) {
    return [];
  }
  return ranges.map((r) => ({
    startLine: r.startLine,
    endLine: r.endLine
  }));
}

/**
 * Reconstructs the pre-frame source text from `frame.lines` so `frames.json`
 * does not need to store a duplicate `previousContent` copy on every frame.
 */
export function getFramePreviousContent(frame: DiffFrame): string {
  if (frame.reason === 'initial') {
    return frame.content;
  }
  const prevLines = frame.lines.filter((line) => line.type !== 'added').map((line) => line.text);
  const trailingNewline = frame.content.endsWith('\n') ? '\n' : '';
  return prevLines.length > 0 ? prevLines.join('\n') + trailingNewline : '';
}

/**
 * Lazily formats a standard unified diff patch for a frame when needed by UI or tools.
 */
export function formatFrameUnifiedDiff(frame: DiffFrame): string {
  if (frame.reason === 'initial') {
    return '';
  }
  const previousContent = getFramePreviousContent(frame);
  if (previousContent === frame.content) {
    return '';
  }
  return createTwoFilesPatch(frame.path, frame.path, previousContent, frame.content, 'before', 'after', {
    context: 3
  });
}

function computeLineDiff(
  previousContent: string,
  content: string,
  isInitial: boolean
): {
  lines: DiffLine[];
  changedLineNumbers: { added: number[]; modified: number[] };
  removedLineCount: number;
} {
  if (isInitial) {
    const normalized = content.replace(/\r\n/g, '\n');
    const rawLines = normalized === '' ? [] : normalized.split('\n');
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '' && normalized.endsWith('\n')) {
      rawLines.pop();
    }
    const lines: DiffLine[] = rawLines.map((text, idx) => ({
      type: 'context',
      oldLineNumber: idx + 1,
      newLineNumber: idx + 1,
      text
    }));
    return {
      lines,
      changedLineNumbers: { added: [], modified: [] },
      removedLineCount: 0
    };
  }

  const parts = diffLines(previousContent, content);
  const lines: DiffLine[] = [];
  const added: number[] = [];
  const modified: number[] = [];
  let oldLine = 1;
  let newLine = 1;
  let removedLineCount = 0;
  let pendingRemovedInHunk = 0;

  for (const part of parts) {
    const partLines = splitChangeLines(part.value);
    if (part.removed) {
      for (const text of partLines) {
        lines.push({
          type: 'removed',
          oldLineNumber: oldLine,
          newLineNumber: null,
          text
        });
        oldLine++;
        removedLineCount++;
      }
      pendingRemovedInHunk += partLines.length;
    } else if (part.added) {
      for (const text of partLines) {
        lines.push({
          type: 'added',
          oldLineNumber: null,
          newLineNumber: newLine,
          text
        });
        if (pendingRemovedInHunk > 0) {
          modified.push(newLine);
          pendingRemovedInHunk--;
        } else {
          added.push(newLine);
        }
        newLine++;
      }
      pendingRemovedInHunk = 0;
    } else {
      for (const text of partLines) {
        lines.push({
          type: 'context',
          oldLineNumber: oldLine,
          newLineNumber: newLine,
          text
        });
        oldLine++;
        newLine++;
      }
      pendingRemovedInHunk = 0;
    }
  }

  return {
    lines,
    changedLineNumbers: { added, modified },
    removedLineCount
  };
}

export function buildDiffFrames(
  recording: RecordingDocument,
  options: BuildDiffFramesOptions = {}
): DiffFramesDocument {
  const idleGapMs = Math.max(100, options.idleGapMs ?? 800);

  const contents: Record<string, string> = {};
  const lastEmittedContent: Record<string, string> = {};
  const selections: Record<string, SelectionRange[]> = {};
  const visibleRanges: Record<string, LineRange[]> = {};

  for (const [fileId, recFile] of Object.entries(recording.files)) {
    contents[fileId] = recFile.initialContent;
    lastEmittedContent[fileId] = recFile.initialContent;
    selections[fileId] = [];
    visibleRanges[fileId] = [];
  }

  const frames: DiffFrame[] = [];
  let activeFileId: string | null = recording.initialActiveFileId;
  let pending: PendingEdit | null = null;

  const emitFrame = (params: {
    t: number;
    reason: DiffFrameReason;
    fileId: string;
    markerLabel?: string;
    frameSelections?: SelectionRange[];
    frameVisibleRanges?: LineRange[];
  }): void => {
    const recFile = recording.files[params.fileId];
    if (!recFile) {
      return;
    }

    const currentContent = contents[params.fileId] ?? recFile.initialContent;
    const prevContent =
      params.reason === 'initial'
        ? currentContent
        : (lastEmittedContent[params.fileId] ?? recFile.initialContent);

    const diffResult = computeLineDiff(
      prevContent,
      currentContent,
      params.reason === 'initial'
    );

    lastEmittedContent[params.fileId] = currentContent;

    frames.push({
      index: frames.length,
      t: params.t,
      endT: params.t,
      durationMs: 0,
      reason: params.reason,
      ...(params.markerLabel !== undefined ? { markerLabel: params.markerLabel } : {}),
      fileId: params.fileId,
      path: recFile.path,
      languageId: recFile.languageId,
      hljsLanguage: recFile.hljsLanguage,
      content: currentContent,
      lines: diffResult.lines,
      changedLineNumbers: diffResult.changedLineNumbers,
      removedLineCount: diffResult.removedLineCount,
      selections: cloneSelections(params.frameSelections ?? selections[params.fileId]),
      visibleRanges: cloneVisibleRanges(params.frameVisibleRanges ?? visibleRanges[params.fileId])
    });
  };

  const flushPending = (): void => {
    if (!pending) {
      return;
    }
    const p = pending;
    pending = null;
    emitFrame({
      t: p.lastEditT,
      reason: 'edit',
      fileId: p.fileId,
      frameSelections: p.selections,
      frameVisibleRanges: p.visibleRanges
    });
  };

  if (activeFileId && recording.files[activeFileId]) {
    emitFrame({
      t: 0,
      reason: 'initial',
      fileId: activeFileId
    });
  }

  for (const event of recording.events) {
    switch (event.type) {
      case 'doc.change': {
        if (!recording.files[event.fileId]) {
          break;
        }
        if (
          pending &&
          (pending.fileId !== event.fileId || event.t - pending.lastEditT >= idleGapMs)
        ) {
          flushPending();
        }
        contents[event.fileId] = applyTextChanges(contents[event.fileId] ?? '', event.changes);
        pending = {
          fileId: event.fileId,
          lastEditT: event.t,
          selections: cloneSelections(selections[event.fileId]),
          visibleRanges: cloneVisibleRanges(visibleRanges[event.fileId])
        };
        break;
      }

      case 'editor.selection': {
        if (recording.files[event.fileId]) {
          selections[event.fileId] = cloneSelections(event.selections);
          if (pending && pending.fileId === event.fileId) {
            pending.selections = cloneSelections(event.selections);
          }
        }
        break;
      }

      case 'editor.viewport': {
        if (recording.files[event.fileId]) {
          visibleRanges[event.fileId] = cloneVisibleRanges(event.visibleRanges);
          if (pending && pending.fileId === event.fileId) {
            pending.visibleRanges = cloneVisibleRanges(event.visibleRanges);
          }
        }
        break;
      }

      case 'editor.active': {
        if (event.fileId === activeFileId) {
          break;
        }
        if (pending) {
          flushPending();
        }
        activeFileId = event.fileId;
        if (event.fileId && recording.files[event.fileId]) {
          emitFrame({
            t: event.t,
            reason: 'file-switch',
            fileId: event.fileId
          });
        }
        break;
      }

      case 'doc.save': {
        if (!recording.files[event.fileId]) {
          break;
        }
        if (
          pending &&
          (pending.fileId !== event.fileId || event.t - pending.lastEditT >= idleGapMs)
        ) {
          flushPending();
        }
        if (pending && pending.fileId === event.fileId) {
          pending = null;
        }
        emitFrame({
          t: event.t,
          reason: 'save',
          fileId: event.fileId
        });
        break;
      }

      case 'marker': {
        const targetFileId = event.fileId ?? activeFileId;
        if (
          pending &&
          (pending.fileId !== targetFileId || event.t - pending.lastEditT >= idleGapMs)
        ) {
          flushPending();
        }
        if (pending && pending.fileId === targetFileId) {
          pending = null;
        }
        if (targetFileId && recording.files[targetFileId]) {
          emitFrame({
            t: event.t,
            reason: 'marker',
            fileId: targetFileId,
            markerLabel: event.label
          });
        }
        break;
      }

      case 'doc.open':
        break;
    }
  }

  flushPending();

  const totalDuration = Math.max(
    recording.durationMs,
    frames.length > 0 ? frames[frames.length - 1].t : 0
  );

  for (let i = 0; i < frames.length; i++) {
    const endT = i < frames.length - 1 ? frames[i + 1].t : totalDuration;
    frames[i].endT = Math.max(frames[i].t, endT);
    frames[i].durationMs = Math.max(0, frames[i].endT - frames[i].t);
  }

  return {
    schemaVersion: FRAMES_SCHEMA_VERSION,
    recordingId: recording.id,
    title: recording.title,
    durationMs: totalDuration,
    idleGapMs,
    ...(recording.audio ? { audio: recording.audio } : {}),
    markers: recording.markers,
    frames
  };
}
