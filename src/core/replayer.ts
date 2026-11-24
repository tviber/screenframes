import { applyTextChanges } from './applyChanges';
import type {
  LineRange,
  MarkerSummary,
  RecordingDocument,
  RecordingEvent,
  ReplayedFileState,
  ReplayState,
  SelectionRange
} from './types';

interface MutableReplayState {
  activeFileId: string | null;
  files: Record<string, ReplayedFileState>;
  lastMarker?: MarkerSummary;
}

interface Checkpoint {
  eventIndex: number;
  t: number;
  state: MutableReplayState;
}

const CHECKPOINT_INTERVAL = 200;

function cloneSelections(selections: readonly SelectionRange[]): SelectionRange[] {
  return selections.map((s) => ({
    anchor: { line: s.anchor.line, character: s.anchor.character },
    active: { line: s.active.line, character: s.active.character },
    ...(s.isReversed !== undefined ? { isReversed: s.isReversed } : {})
  }));
}

function cloneVisibleRanges(ranges: readonly LineRange[]): LineRange[] {
  return ranges.map((r) => ({
    startLine: r.startLine,
    endLine: r.endLine
  }));
}

function cloneMutableState(state: MutableReplayState): MutableReplayState {
  const files: Record<string, ReplayedFileState> = {};
  for (const [fileId, file] of Object.entries(state.files)) {
    files[fileId] = {
      fileId: file.fileId,
      path: file.path,
      languageId: file.languageId,
      hljsLanguage: file.hljsLanguage,
      content: file.content,
      selections: cloneSelections(file.selections),
      visibleRanges: cloneVisibleRanges(file.visibleRanges),
      isOpen: file.isOpen
    };
  }

  return {
    activeFileId: state.activeFileId,
    files,
    ...(state.lastMarker ? { lastMarker: { ...state.lastMarker } } : {})
  };
}

function buildInitialState(recording: RecordingDocument): MutableReplayState {
  const files: Record<string, ReplayedFileState> = {};
  for (const [fileId, recFile] of Object.entries(recording.files)) {
    files[fileId] = {
      fileId,
      path: recFile.path,
      languageId: recFile.languageId,
      hljsLanguage: recFile.hljsLanguage,
      content: recFile.initialContent,
      selections: [],
      visibleRanges: [],
      isOpen: recFile.capturedAtMs === 0
    };
  }

  return {
    activeFileId: recording.initialActiveFileId,
    files
  };
}

function applyEvent(state: MutableReplayState, event: RecordingEvent): void {
  switch (event.type) {
    case 'doc.open': {
      const file = state.files[event.fileId];
      if (file) {
        file.isOpen = true;
      }
      break;
    }
    case 'doc.change': {
      const file = state.files[event.fileId];
      if (file) {
        file.isOpen = true;
        file.content = applyTextChanges(file.content, event.changes);
      }
      break;
    }
    case 'doc.save': {
      const file = state.files[event.fileId];
      if (file) {
        file.isOpen = true;
      }
      break;
    }
    case 'editor.active': {
      state.activeFileId = event.fileId;
      if (event.fileId && state.files[event.fileId]) {
        state.files[event.fileId].isOpen = true;
      }
      break;
    }
    case 'editor.selection': {
      const file = state.files[event.fileId];
      if (file) {
        file.isOpen = true;
        file.selections = cloneSelections(event.selections);
      }
      break;
    }
    case 'editor.viewport': {
      const file = state.files[event.fileId];
      if (file) {
        file.isOpen = true;
        file.visibleRanges = cloneVisibleRanges(event.visibleRanges);
      }
      break;
    }
    case 'marker': {
      state.lastMarker = {
        t: event.t,
        label: event.label,
        ...(event.fileId !== undefined ? { fileId: event.fileId } : {}),
        ...(event.line !== undefined ? { line: event.line } : {})
      };
      break;
    }
  }
}

/**
 * Deterministic timeline replayer for a RecordingDocument with periodic checkpoints
 * for fast scrubbing in both the VS Code webview player and headless verification.
 */
export class RecordingReplayer {
  private readonly recording: RecordingDocument;
  private readonly checkpoints: Checkpoint[] = [];

  constructor(recording: RecordingDocument) {
    this.recording = recording;
    this.buildCheckpoints();
  }

  private buildCheckpoints(): void {
    const state = buildInitialState(this.recording);
    this.checkpoints.push({
      eventIndex: -1,
      t: 0,
      state: cloneMutableState(state)
    });

    const events = this.recording.events;
    for (let i = 0; i < events.length; i++) {
      applyEvent(state, events[i]);
      if ((i + 1) % CHECKPOINT_INTERVAL === 0) {
        this.checkpoints.push({
          eventIndex: i,
          t: events[i].t,
          state: cloneMutableState(state)
        });
      }
    }
  }

  getStateAt(timeMs: number): ReplayState {
    const targetT = Math.max(0, timeMs);
    const events = this.recording.events;

    // Binary search for the last checkpoint whose event timestamp <= targetT
    let lo = 0;
    let hi = this.checkpoints.length - 1;
    let chosenIdx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.checkpoints[mid].t <= targetT) {
        chosenIdx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const checkpoint = this.checkpoints[chosenIdx];
    const state = cloneMutableState(checkpoint.state);

    for (let i = checkpoint.eventIndex + 1; i < events.length; i++) {
      const event = events[i];
      if (event.t > targetT) {
        break;
      }
      applyEvent(state, event);
    }

    // Ensure files with capturedAtMs <= targetT are marked open even without a separate doc.open
    for (const [fileId, recFile] of Object.entries(this.recording.files)) {
      if (recFile.capturedAtMs <= targetT && state.files[fileId]) {
        state.files[fileId].isOpen = true;
      }
    }

    return {
      t: targetT,
      activeFileId: state.activeFileId,
      files: state.files,
      ...(state.lastMarker ? { lastMarker: state.lastMarker } : {})
    };
  }
}

/**
 * Replays all events in a RecordingDocument from start to finish and returns final file contents.
 */
export function replayToEnd(recording: RecordingDocument): Record<string, string> {
  const state = buildInitialState(recording);
  for (const event of recording.events) {
    applyEvent(state, event);
  }
  const contents: Record<string, string> = {};
  for (const [fileId, file] of Object.entries(state.files)) {
    contents[fileId] = file.content;
  }
  return contents;
}

/**
 * Verifies that replaying `recording` from initialContent produces the exact `expectedFinalContents`.
 */
export function verifyRecordingReplay(
  recording: RecordingDocument,
  expectedFinalContents: Record<string, string>
): { ok: boolean; mismatches: string[] } {
  const replayed = replayToEnd(recording);
  const mismatches: string[] = [];

  const allFileIds = new Set([...Object.keys(replayed), ...Object.keys(expectedFinalContents)]);
  for (const fileId of allFileIds) {
    if (!(fileId in replayed)) {
      mismatches.push(`Missing file in recording replay: ${fileId}`);
      continue;
    }
    if (!(fileId in expectedFinalContents)) {
      mismatches.push(`Unexpected extra file in recording replay: ${fileId}`);
      continue;
    }
    if (replayed[fileId] !== expectedFinalContents[fileId]) {
      mismatches.push(
        `Content mismatch for ${fileId}: expected length ${expectedFinalContents[fileId].length}, replayed length ${replayed[fileId].length}`
      );
    }
  }

  return {
    ok: mismatches.length === 0,
    mismatches
  };
}
