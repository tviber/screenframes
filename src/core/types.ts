export const SCHEMA_VERSION = '1.0.0';
export const FRAMES_SCHEMA_VERSION = '1.0.0';

export interface Position {
  /** 0-based line index */
  line: number;
  /** 0-based UTF-16 character offset within the line */
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

export interface TextChange {
  range: Range;
  /** 0-based UTF-16 code unit offset from the start of the document */
  rangeOffset: number;
  /** Number of UTF-16 code units replaced */
  rangeLength: number;
  /** Replacement text */
  text: string;
}

export interface SelectionRange {
  anchor: Position;
  active: Position;
  isReversed?: boolean;
}

export interface LineRange {
  /** 0-based inclusive start line */
  startLine: number;
  /** 0-based inclusive end line */
  endLine: number;
}

export type AudioFormat = 'wav' | 'm4a' | 'ogg' | 'mp3';

export type RecordingSelection =
  | { kind: 'workspace'; workspaceUri: string }
  | { kind: 'files'; fileUris: string[] };

export interface AudioTrackInfo {
  /** Relative filename inside the recording folder, e.g. "audio.wav" */
  file: string;
  format: AudioFormat;
  codec: string;
  sampleRate: number;
  channels: number;
  device: string;
  durationMs: number;
  /** Audio timeline offset relative to recording t=0 (ms). Positive means audio started after t=0. */
  startOffsetMs: number;
  sizeBytes?: number;
}

export interface RecordedFile {
  fileId: string;
  path: string;
  uri: string;
  languageId: string;
  hljsLanguage: string;
  eol: '\n' | '\r\n';
  capturedAtMs: number;
  initialContent: string;
  initialSha256: string;
  initialLineCount: number;
  finalSha256?: string;
  finalLineCount?: number;
}

export interface MarkerSummary {
  t: number;
  label: string;
  fileId?: string;
  line?: number;
}

export interface DocOpenEvent {
  seq: number;
  t: number;
  type: 'doc.open';
  fileId: string;
}

export interface DocChangeEvent {
  seq: number;
  t: number;
  type: 'doc.change';
  fileId: string;
  reason?: 'undo' | 'redo';
  changes: TextChange[];
}

export interface DocSaveEvent {
  seq: number;
  t: number;
  type: 'doc.save';
  fileId: string;
}

export interface EditorActiveEvent {
  seq: number;
  t: number;
  type: 'editor.active';
  fileId: string | null;
}

export interface EditorSelectionEvent {
  seq: number;
  t: number;
  type: 'editor.selection';
  fileId: string;
  kind?: 'keyboard' | 'mouse' | 'command';
  selections: SelectionRange[];
}

export interface EditorViewportEvent {
  seq: number;
  t: number;
  type: 'editor.viewport';
  fileId: string;
  visibleRanges: LineRange[];
}

export interface MarkerEvent {
  seq: number;
  t: number;
  type: 'marker';
  label: string;
  fileId?: string;
  line?: number;
}

export type RecordingEvent =
  | DocOpenEvent
  | DocChangeEvent
  | DocSaveEvent
  | EditorActiveEvent
  | EditorSelectionEvent
  | EditorViewportEvent
  | MarkerEvent;

export interface RecordingStats {
  eventCount: number;
  changeEventCount: number;
  fileCount: number;
  markerCount: number;
  verifiedReplay: boolean;
}

export interface RecordingDocument {
  schemaVersion: string;
  id: string;
  title: string;
  createdAt: string;
  durationMs: number;
  workspaceName?: string;
  workspaceRoot?: string;
  recordingScope: 'visited' | 'activeFileOnly';
  /** Explicit scope chosen for this session; absent in older recordings. */
  recordingSelection?: RecordingSelection;
  editor: {
    name: string;
    version: string;
    extensionVersion: string;
    platform: string;
  };
  audio?: AudioTrackInfo;
  initialActiveFileId: string | null;
  files: Record<string, RecordedFile>;
  markers: MarkerSummary[];
  events: RecordingEvent[];
  stats: RecordingStats;
}

export interface DiffLine {
  type: 'context' | 'added' | 'removed';
  /** 1-based line number in previousContent (null for added lines) */
  oldLineNumber: number | null;
  /** 1-based line number in content (null for removed lines) */
  newLineNumber: number | null;
  text: string;
}

export type DiffFrameReason = 'initial' | 'edit' | 'file-switch' | 'save' | 'marker';

export interface DiffFrame {
  index: number;
  t: number;
  endT: number;
  durationMs: number;
  reason: DiffFrameReason;
  markerLabel?: string;
  fileId: string;
  path: string;
  languageId: string;
  hljsLanguage: string;
  content: string;
  lines: DiffLine[];
  /** 1-based line numbers in `content` */
  changedLineNumbers: {
    added: number[];
    modified: number[];
  };
  removedLineCount: number;
  selections: SelectionRange[];
  visibleRanges: LineRange[];
}

export interface DiffFramesDocument {
  schemaVersion: string;
  recordingId: string;
  title: string;
  durationMs: number;
  idleGapMs: number;
  audio?: AudioTrackInfo;
  markers: MarkerSummary[];
  frames: DiffFrame[];
}

export interface ReplayedFileState {
  fileId: string;
  path: string;
  languageId: string;
  hljsLanguage: string;
  content: string;
  selections: SelectionRange[];
  visibleRanges: LineRange[];
  isOpen: boolean;
}

export interface ReplayState {
  t: number;
  activeFileId: string | null;
  files: Record<string, ReplayedFileState>;
  lastMarker?: MarkerSummary;
}
