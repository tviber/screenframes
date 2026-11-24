import * as path from 'node:path';
import * as vscode from 'vscode';
import { getCodecForFormat } from '../audio/ffmpegDiscovery';
import { FfmpegAudioRecorder } from '../audio/ffmpegRecorder';
import type { AudioStopResult, IAudioRecorder } from '../audio/types';
import type { ScreenFramesConfig } from '../config';
import {
  applyTextChanges,
  countLines,
  createFullReplacementChange
} from '../core/applyChanges';
import { buildDiffFrames } from '../core/diffEngine';
import { mapLanguageIdToHljs } from '../core/languageMap';
import { verifyRecordingReplay } from '../core/replayer';
import {
  SCHEMA_VERSION,
  type AudioTrackInfo,
  type DiffFramesDocument,
  type LineRange,
  type MarkerSummary,
  type RecordedFile,
  type RecordingDocument,
  type RecordingEvent,
  type SelectionRange,
  type TextChange
} from '../core/types';
import {
  createRecordingFolderName,
  ensureUniqueRecordingDir,
  writeDiffFramesAtomic,
  writeRecordingAtomic
} from '../storage/recordingStore';
import { shouldTrackDocument, toRecordedPath } from './documentFilter';
import { sha256Hex } from './hash';
import { EventJournal } from './journal';

export type SessionRecorderState = 'idle' | 'starting' | 'recording' | 'stopping';

export interface SessionStatusSnapshot {
  state: SessionRecorderState;
  startPerfNow?: number;
  recordingDir?: string;
  fileCount: number;
  eventCount: number;
  markerCount: number;
  hasAudio: boolean;
}

export interface SessionStopResult {
  recordingDir: string;
  recordingJsonPath: string;
  framesJsonPath?: string;
  recording: RecordingDocument;
  diffFrames?: DiffFramesDocument;
}

export interface SessionRecorderStartOptions {
  config: ScreenFramesConfig;
  outputDir: string;
  workspaceName?: string;
  workspaceRoot?: string;
  extensionVersion: string;
  ffmpegPath?: string;
}

function selectionsEqual(a: readonly SelectionRange[], b: readonly SelectionRange[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const sa = a[i];
    const sb = b[i];
    if (
      sa.anchor.line !== sb.anchor.line ||
      sa.anchor.character !== sb.anchor.character ||
      sa.active.line !== sb.active.line ||
      sa.active.character !== sb.active.character ||
      Boolean(sa.isReversed) !== Boolean(sb.isReversed)
    ) {
      return false;
    }
  }
  return true;
}

function lineRangesEqual(a: readonly LineRange[], b: readonly LineRange[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i].startLine !== b[i].startLine || a[i].endLine !== b[i].endLine) {
      return false;
    }
  }
  return true;
}

function mapSelections(selections: readonly vscode.Selection[]): SelectionRange[] {
  return selections.map((s) => ({
    anchor: { line: s.anchor.line, character: s.anchor.character },
    active: { line: s.active.line, character: s.active.character },
    ...(s.isReversed ? { isReversed: true } : {})
  }));
}

function mapVisibleRanges(ranges: readonly vscode.Range[]): LineRange[] {
  return ranges.map((r) => ({
    startLine: r.start.line,
    endLine: r.end.line
  }));
}

export class SessionRecorder implements vscode.Disposable {
  private state: SessionRecorderState = 'idle';
  private readonly statusEmitter = new vscode.EventEmitter<SessionStatusSnapshot>();
  readonly onDidChangeStatus = this.statusEmitter.event;

  private options?: SessionRecorderStartOptions;
  private recordingId = '';
  private title = '';
  private createdAt = '';
  private startPerfNow = 0;
  private recordingDir = '';
  private journal?: EventJournal;
  private audioRecorder?: IAudioRecorder;
  private audioEnabled = false;
  private disposables: vscode.Disposable[] = [];

  private nextSeq = 0;
  private initialActiveFileId: string | null = null;
  private currentActiveFileId: string | null = null;

  private readonly uriToFileId = new Map<string, string>();
  private readonly files = new Map<string, RecordedFile>();
  private readonly trackedFileIds = new Set<string>();
  private readonly preChangeSnapshots = new Map<string, string>();
  private readonly shadowContents = new Map<string, string>();
  private readonly lastSelectionByFile = new Map<string, SelectionRange[]>();
  private readonly lastViewportByFile = new Map<string, LineRange[]>();

  private readonly selectionTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingSelections = new Map<
    string,
    { kind?: 'keyboard' | 'mouse' | 'command'; selections: SelectionRange[]; t: number }
  >();

  private readonly viewportTimers = new Map<string, NodeJS.Timeout>();
  private readonly lastViewportEmitMs = new Map<string, number>();
  private readonly pendingViewports = new Map<string, { ranges: LineRange[]; t: number }>();

  private readonly events: RecordingEvent[] = [];
  private readonly markers: MarkerSummary[] = [];

  getState(): SessionRecorderState {
    return this.state;
  }

  getStatusSnapshot(): SessionStatusSnapshot {
    return {
      state: this.state,
      ...(this.state === 'recording' ? { startPerfNow: this.startPerfNow } : {}),
      ...(this.recordingDir ? { recordingDir: this.recordingDir } : {}),
      fileCount: this.files.size,
      eventCount: this.events.length,
      markerCount: this.markers.length,
      hasAudio: this.audioEnabled
    };
  }

  async start(options: SessionRecorderStartOptions): Promise<void> {
    if (this.state !== 'idle') {
      throw new Error(`Cannot start recording while state is '${this.state}'.`);
    }

    this.resetInternalState();
    this.options = options;
    this.setState('starting');

    const activeEditor = vscode.window.activeTextEditor;
    const activeDocTrackable = activeEditor
      ? this.isTrackableDocument(activeEditor.document)
      : false;

    if (options.config.recordingScope === 'activeFileOnly' && !activeDocTrackable) {
      this.setState('idle');
      throw new Error(
        'Recording scope is set to "activeFileOnly", so please open and focus a code or Markdown file before starting.'
      );
    }

    const now = new Date();
    const activeTitleHint =
      activeEditor && activeDocTrackable
        ? path.basename(
            toRecordedPath(
              activeEditor.document.uri.toString(),
              activeEditor.document.uri.fsPath,
              options.workspaceRoot
            )
          )
        : options.workspaceName || 'session';

    const folderName = createRecordingFolderName(now, activeTitleHint);
    this.recordingDir = await ensureUniqueRecordingDir(options.outputDir, folderName);
    this.recordingId = path.basename(this.recordingDir);
    this.title = activeTitleHint || this.recordingId;
    this.journal = new EventJournal(path.join(this.recordingDir, 'events.jsonl'));

    if (options.config.recordAudio && options.ffmpegPath) {
      const audioFileName = `audio.${options.config.audioFormat}`;
      const audioOutputPath = path.join(this.recordingDir, audioFileName);
      const recorder = new FfmpegAudioRecorder({
        ffmpegPath: options.ffmpegPath,
        device: options.config.audioDevice,
        format: options.config.audioFormat,
        sampleRate: options.config.audioSampleRate,
        channels: options.config.audioChannels,
        outputPath: audioOutputPath
      });
      try {
        await recorder.start();
        this.audioRecorder = recorder;
        this.audioEnabled = true;
      } catch (err) {
        await recorder.abort().catch(() => {});
        await this.cleanupFailedStart();
        this.setState('idle');
        throw err;
      }
    }

    this.startPerfNow = performance.now();
    this.createdAt = new Date().toISOString();

    // Cache pre-change snapshots of all currently open trackable documents
    for (const doc of vscode.workspace.textDocuments) {
      if (
        shouldTrackDocument({
          scheme: doc.uri.scheme,
          fsPath: doc.uri.fsPath,
          uriString: doc.uri.toString(),
          outputDirFsPath: options.outputDir,
          recordingScope: 'visited'
        })
      ) {
        this.preChangeSnapshots.set(doc.uri.toString(), doc.getText());
      }
    }

    // Enroll initial active editor at t=0 if trackable
    if (activeEditor && activeDocTrackable) {
      const fileId = this.enrollDocument(activeEditor.document, 0, false);
      this.initialActiveFileId = fileId;
      this.currentActiveFileId = fileId;

      if (options.config.recordSelections) {
        const sels = mapSelections(activeEditor.selections);
        this.lastSelectionByFile.set(fileId, sels);
        this.pushEvent({
          seq: this.nextSeq++,
          t: 0,
          type: 'editor.selection',
          fileId,
          selections: sels
        });
      }

      if (options.config.recordViewport) {
        const ranges = mapVisibleRanges(activeEditor.visibleRanges);
        this.lastViewportByFile.set(fileId, ranges);
        this.pushEvent({
          seq: this.nextSeq++,
          t: 0,
          type: 'editor.viewport',
          fileId,
          visibleRanges: ranges
        });
      }
    }

    this.registerListeners();
    this.setState('recording');
  }

  addMarker(label: string, capturedAtPerfNow: number): MarkerSummary | undefined {
    if (this.state !== 'recording') {
      return undefined;
    }

    const trimmed = label.trim();
    if (!trimmed) {
      return undefined;
    }

    const t = this.elapsedMs(capturedAtPerfNow);
    const activeEditor = vscode.window.activeTextEditor;
    let fileId: string | undefined;
    let line: number | undefined;

    if (activeEditor && this.isTrackableDocument(activeEditor.document)) {
      fileId = this.uriToFileId.get(activeEditor.document.uri.toString()) ?? this.currentActiveFileId ?? undefined;
      line = activeEditor.selection.active.line;
    } else if (this.currentActiveFileId) {
      fileId = this.currentActiveFileId;
    }

    const summary: MarkerSummary = {
      t,
      label: trimmed,
      ...(fileId !== undefined ? { fileId } : {}),
      ...(line !== undefined ? { line } : {})
    };
    this.markers.push(summary);

    this.pushEvent({
      seq: this.nextSeq++,
      t,
      type: 'marker',
      label: trimmed,
      ...(fileId !== undefined ? { fileId } : {}),
      ...(line !== undefined ? { line } : {})
    });

    this.emitStatus();
    return summary;
  }

  async stop(): Promise<SessionStopResult> {
    if (this.state !== 'recording' || !this.options) {
      throw new Error(`Cannot stop recording while state is '${this.state}'.`);
    }

    this.setState('stopping');

    this.flushPendingThrottledEvents();
    this.disposeListeners();

    const stopPerfNow = performance.now();
    const recordingDir = this.recordingDir;
    const options = this.options;

    let audioResult: AudioStopResult | undefined;
    if (this.audioRecorder) {
      audioResult = await this.audioRecorder.stop();
    }

    // Sort events & markers stably by timestamp in case a prompt/throttle overlapped
    const sortedEvents = [...this.events].sort((a, b) => a.t - b.t || a.seq - b.seq);
    const sortedMarkers = [...this.markers].sort((a, b) => a.t - b.t);
    const lastEventT = sortedEvents.length > 0 ? sortedEvents[sortedEvents.length - 1].t : 0;
    const elapsedStopMs = Math.max(0, Math.round(stopPerfNow - this.startPerfNow));
    const durationMs = Math.max(elapsedStopMs, audioResult?.durationMs ?? 0, lastEventT);

    let audioTrack: AudioTrackInfo | undefined;
    if (audioResult && this.audioEnabled) {
      const anchor = audioResult.audioAnchorPerfNow ?? this.audioRecorder?.getAudioAnchorPerfNow();
      const startOffsetMs = anchor !== undefined ? Math.round(anchor - this.startPerfNow) : 0;
      audioTrack = {
        file: path.basename(audioResult.filePath),
        format: options.config.audioFormat,
        codec: getCodecForFormat(options.config.audioFormat),
        sampleRate: options.config.audioSampleRate,
        channels: options.config.audioChannels,
        device: options.config.audioDevice,
        durationMs: audioResult.durationMs,
        startOffsetMs,
        sizeBytes: audioResult.sizeBytes
      };
    }

    const filesRecord: Record<string, RecordedFile> = {};
    const expectedFinals: Record<string, string> = {};
    for (const [fileId, file] of this.files.entries()) {
      const finalContent = this.shadowContents.get(fileId) ?? file.initialContent;
      expectedFinals[fileId] = finalContent;
      filesRecord[fileId] = {
        ...file,
        finalSha256: sha256Hex(finalContent),
        finalLineCount: countLines(finalContent)
      };
    }

    const changeEventCount = sortedEvents.filter((e) => e.type === 'doc.change').length;
    const draftDoc: RecordingDocument = {
      schemaVersion: SCHEMA_VERSION,
      id: this.recordingId,
      title: this.title,
      createdAt: this.createdAt,
      durationMs,
      ...(options.workspaceName ? { workspaceName: options.workspaceName } : {}),
      ...(options.workspaceRoot ? { workspaceRoot: options.workspaceRoot } : {}),
      recordingScope: options.config.recordingScope,
      editor: {
        name: vscode.env.appName,
        version: vscode.version,
        extensionVersion: options.extensionVersion,
        platform: process.platform
      },
      ...(audioTrack ? { audio: audioTrack } : {}),
      initialActiveFileId: this.initialActiveFileId,
      files: filesRecord,
      markers: sortedMarkers,
      events: sortedEvents,
      stats: {
        eventCount: sortedEvents.length,
        changeEventCount,
        fileCount: Object.keys(filesRecord).length,
        markerCount: sortedMarkers.length,
        verifiedReplay: false
      }
    };

    const verification = verifyRecordingReplay(draftDoc, expectedFinals);
    draftDoc.stats.verifiedReplay = verification.ok;

    await this.journal?.flushAndClose();
    const recordingJsonPath = await writeRecordingAtomic(recordingDir, draftDoc);

    let diffFrames: DiffFramesDocument | undefined;
    let framesJsonPath: string | undefined;
    if (options.config.autoExportDiffFrames) {
      diffFrames = buildDiffFrames(draftDoc, {
        idleGapMs: options.config.diffFrameIdleGapMs
      });
      framesJsonPath = await writeDiffFramesAtomic(recordingDir, diffFrames);
    }

    await this.journal?.remove();

    this.resetInternalState();
    this.setState('idle');

    return {
      recordingDir,
      recordingJsonPath,
      ...(framesJsonPath ? { framesJsonPath } : {}),
      recording: draftDoc,
      ...(diffFrames ? { diffFrames } : {})
    };
  }

  dispose(): void {
    this.clearTimers();
    this.disposeListeners();
    if (this.audioRecorder) {
      void this.audioRecorder.abort();
      this.audioRecorder = undefined;
    }
    void this.journal?.flushAndClose();
    this.statusEmitter.dispose();
  }

  private setState(state: SessionRecorderState): void {
    this.state = state;
    this.emitStatus();
  }

  private emitStatus(): void {
    this.statusEmitter.fire(this.getStatusSnapshot());
  }

  private elapsedMs(now = performance.now()): number {
    return Math.max(0, Math.round(now - this.startPerfNow));
  }

  private isTrackableDocument(doc: vscode.TextDocument): boolean {
    if (!this.options) {
      return false;
    }
    const uriString = doc.uri.toString();
    const existingId = this.uriToFileId.get(uriString);
    return shouldTrackDocument({
      scheme: doc.uri.scheme,
      fsPath: doc.uri.fsPath,
      uriString,
      outputDirFsPath: this.options.outputDir,
      recordingScope: this.options.config.recordingScope,
      trackedFileIds: this.trackedFileIds,
      fileId: existingId ?? uriString
    });
  }

  private enrollDocument(
    doc: vscode.TextDocument,
    capturedAtMs: number,
    emitOpenEvent: boolean,
    initialOverride?: string
  ): string {
    const uriString = doc.uri.toString();
    const existing = this.uriToFileId.get(uriString);
    if (existing) {
      return existing;
    }

    const fileId = `file-${this.files.size + 1}`;
    const recordedPath = toRecordedPath(
      uriString,
      doc.uri.fsPath,
      this.options?.workspaceRoot
    );
    const initialContent =
      initialOverride ?? this.preChangeSnapshots.get(uriString) ?? doc.getText();
    const eol: '\n' | '\r\n' = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';

    const recordedFile: RecordedFile = {
      fileId,
      path: recordedPath,
      uri: uriString,
      languageId: doc.languageId,
      hljsLanguage: mapLanguageIdToHljs(doc.languageId, recordedPath),
      eol,
      capturedAtMs,
      initialContent,
      initialSha256: sha256Hex(initialContent),
      initialLineCount: countLines(initialContent)
    };

    this.uriToFileId.set(uriString, fileId);
    this.trackedFileIds.add(fileId);
    this.files.set(fileId, recordedFile);
    this.shadowContents.set(fileId, initialContent);

    if (emitOpenEvent) {
      this.pushEvent({
        seq: this.nextSeq++,
        t: capturedAtMs,
        type: 'doc.open',
        fileId
      });
    }

    return fileId;
  }

  private pushEvent(event: RecordingEvent): void {
    this.events.push(event);
    this.journal?.append(event);
  }

  private registerListeners(): void {
    const config = this.options!.config;

    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        if (this.state !== 'recording' || !this.options) {
          return;
        }
        const uriString = doc.uri.toString();
        if (
          !this.uriToFileId.has(uriString) &&
          shouldTrackDocument({
            scheme: doc.uri.scheme,
            fsPath: doc.uri.fsPath,
            uriString,
            outputDirFsPath: this.options.outputDir,
            recordingScope: 'visited'
          })
        ) {
          this.preChangeSnapshots.set(uriString, doc.getText());
        }
      }),

      vscode.workspace.onDidChangeTextDocument((event) => {
        if (this.state !== 'recording' || !this.options) {
          return;
        }
        if (event.contentChanges.length === 0) {
          return;
        }
        if (!this.isTrackableDocument(event.document)) {
          return;
        }

        const t = this.elapsedMs();
        const uriString = event.document.uri.toString();
        let fileId = this.uriToFileId.get(uriString);
        if (!fileId) {
          fileId = this.enrollDocument(event.document, t, true);
        }

        const prevShadow = this.shadowContents.get(fileId) ?? '';
        const actualText = event.document.getText();
        let changes: TextChange[] = event.contentChanges.map((c) => ({
          range: {
            start: { line: c.range.start.line, character: c.range.start.character },
            end: { line: c.range.end.line, character: c.range.end.character }
          },
          rangeOffset: c.rangeOffset,
          rangeLength: c.rangeLength,
          text: c.text
        }));

        let replayedOk = false;
        try {
          const replayed = applyTextChanges(prevShadow, changes);
          replayedOk = replayed === actualText;
        } catch {
          replayedOk = false;
        }

        if (!replayedOk) {
          changes = [createFullReplacementChange(prevShadow, actualText)];
        }

        this.shadowContents.set(fileId, actualText);

        let reason: 'undo' | 'redo' | undefined;
        if (event.reason === vscode.TextDocumentChangeReason.Undo) {
          reason = 'undo';
        } else if (event.reason === vscode.TextDocumentChangeReason.Redo) {
          reason = 'redo';
        }

        this.pushEvent({
          seq: this.nextSeq++,
          t,
          type: 'doc.change',
          fileId,
          ...(reason ? { reason } : {}),
          changes
        });
        this.emitStatus();
      }),

      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (this.state !== 'recording' || !this.options) {
          return;
        }
        const t = this.elapsedMs();

        if (!editor) {
          if (vscode.window.visibleTextEditors.length === 0 && this.currentActiveFileId !== null) {
            this.currentActiveFileId = null;
            this.pushEvent({
              seq: this.nextSeq++,
              t,
              type: 'editor.active',
              fileId: null
            });
          }
          return;
        }

        if (!this.isTrackableDocument(editor.document)) {
          return;
        }

        const uriString = editor.document.uri.toString();
        let fileId = this.uriToFileId.get(uriString);
        if (!fileId) {
          fileId = this.enrollDocument(editor.document, t, true);
        }

        if (this.currentActiveFileId !== fileId) {
          this.currentActiveFileId = fileId;
          this.pushEvent({
            seq: this.nextSeq++,
            t,
            type: 'editor.active',
            fileId
          });
        }

        if (config.recordSelections) {
          const sels = mapSelections(editor.selections);
          const prev = this.lastSelectionByFile.get(fileId);
          if (!prev || !selectionsEqual(prev, sels)) {
            this.lastSelectionByFile.set(fileId, sels);
            this.pushEvent({
              seq: this.nextSeq++,
              t,
              type: 'editor.selection',
              fileId,
              selections: sels
            });
          }
        }

        if (config.recordViewport) {
          const ranges = mapVisibleRanges(editor.visibleRanges);
          const prev = this.lastViewportByFile.get(fileId);
          if (!prev || !lineRangesEqual(prev, ranges)) {
            this.lastViewportByFile.set(fileId, ranges);
            this.pushEvent({
              seq: this.nextSeq++,
              t,
              type: 'editor.viewport',
              fileId,
              visibleRanges: ranges
            });
          }
        }
      }),

      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (this.state !== 'recording' || !config.recordSelections) {
          return;
        }
        if (!this.isTrackableDocument(event.textEditor.document)) {
          return;
        }

        const t = this.elapsedMs();
        const uriString = event.textEditor.document.uri.toString();
        const fileId =
          this.uriToFileId.get(uriString) ??
          this.enrollDocument(event.textEditor.document, t, true);
        const sels = mapSelections(event.selections);

        let kind: 'keyboard' | 'mouse' | 'command' | undefined;
        if (event.kind === vscode.TextEditorSelectionChangeKind.Keyboard) {
          kind = 'keyboard';
        } else if (event.kind === vscode.TextEditorSelectionChangeKind.Mouse) {
          kind = 'mouse';
        } else if (event.kind === vscode.TextEditorSelectionChangeKind.Command) {
          kind = 'command';
        }

        if (kind === 'mouse') {
          this.pendingSelections.set(fileId, { kind, selections: sels, t });
          if (!this.selectionTimers.has(fileId)) {
            const timer = setTimeout(() => {
              this.selectionTimers.delete(fileId);
              this.flushSelectionForFile(fileId);
            }, 50);
            this.selectionTimers.set(fileId, timer);
          }
          return;
        }

        // Cancel any pending mouse selection timer and emit keyboard/command immediately
        const existingTimer = this.selectionTimers.get(fileId);
        if (existingTimer) {
          clearTimeout(existingTimer);
          this.selectionTimers.delete(fileId);
        }
        this.pendingSelections.delete(fileId);

        const prev = this.lastSelectionByFile.get(fileId);
        if (prev && selectionsEqual(prev, sels)) {
          return;
        }
        this.lastSelectionByFile.set(fileId, sels);
        this.pushEvent({
          seq: this.nextSeq++,
          t,
          type: 'editor.selection',
          fileId,
          ...(kind ? { kind } : {}),
          selections: sels
        });
      }),

      vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
        if (this.state !== 'recording' || !config.recordViewport) {
          return;
        }
        if (!this.isTrackableDocument(event.textEditor.document)) {
          return;
        }

        const nowPerf = performance.now();
        const t = this.elapsedMs(nowPerf);
        const uriString = event.textEditor.document.uri.toString();
        const fileId =
          this.uriToFileId.get(uriString) ??
          this.enrollDocument(event.textEditor.document, t, true);
        const ranges = mapVisibleRanges(event.visibleRanges);

        const lastEmit = this.lastViewportEmitMs.get(fileId) ?? -Infinity;
        if (nowPerf - lastEmit >= 100 && !this.viewportTimers.has(fileId)) {
          this.lastViewportEmitMs.set(fileId, nowPerf);
          this.emitViewportIfChanged(fileId, ranges, t);
          return;
        }

        this.pendingViewports.set(fileId, { ranges, t });
        if (!this.viewportTimers.has(fileId)) {
          const waitMs = Math.max(10, 100 - (nowPerf - lastEmit));
          const timer = setTimeout(() => {
            this.viewportTimers.delete(fileId);
            this.flushViewportForFile(fileId);
          }, waitMs);
          this.viewportTimers.set(fileId, timer);
        }
      }),

      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (this.state !== 'recording' || !this.isTrackableDocument(doc)) {
          return;
        }
        const t = this.elapsedMs();
        const uriString = doc.uri.toString();
        const fileId =
          this.uriToFileId.get(uriString) ?? this.enrollDocument(doc, t, true);
        this.pushEvent({
          seq: this.nextSeq++,
          t,
          type: 'doc.save',
          fileId
        });
      })
    );
  }

  private flushSelectionForFile(fileId: string): void {
    const pending = this.pendingSelections.get(fileId);
    if (!pending) {
      return;
    }
    this.pendingSelections.delete(fileId);
    const prev = this.lastSelectionByFile.get(fileId);
    if (prev && selectionsEqual(prev, pending.selections)) {
      return;
    }
    this.lastSelectionByFile.set(fileId, pending.selections);
    this.pushEvent({
      seq: this.nextSeq++,
      t: pending.t,
      type: 'editor.selection',
      fileId,
      ...(pending.kind ? { kind: pending.kind } : {}),
      selections: pending.selections
    });
  }

  private emitViewportIfChanged(fileId: string, ranges: LineRange[], t: number): void {
    const prev = this.lastViewportByFile.get(fileId);
    if (prev && lineRangesEqual(prev, ranges)) {
      return;
    }
    this.lastViewportByFile.set(fileId, ranges);
    this.pushEvent({
      seq: this.nextSeq++,
      t,
      type: 'editor.viewport',
      fileId,
      visibleRanges: ranges
    });
  }

  private flushViewportForFile(fileId: string): void {
    const pending = this.pendingViewports.get(fileId);
    if (!pending) {
      return;
    }
    this.pendingViewports.delete(fileId);
    this.lastViewportEmitMs.set(fileId, performance.now());
    this.emitViewportIfChanged(fileId, pending.ranges, pending.t);
  }

  private flushPendingThrottledEvents(): void {
    for (const [fileId, timer] of this.selectionTimers.entries()) {
      clearTimeout(timer);
      this.selectionTimers.delete(fileId);
      this.flushSelectionForFile(fileId);
    }
    for (const [fileId, timer] of this.viewportTimers.entries()) {
      clearTimeout(timer);
      this.viewportTimers.delete(fileId);
      this.flushViewportForFile(fileId);
    }
  }

  private clearTimers(): void {
    for (const timer of this.selectionTimers.values()) {
      clearTimeout(timer);
    }
    this.selectionTimers.clear();
    this.pendingSelections.clear();

    for (const timer of this.viewportTimers.values()) {
      clearTimeout(timer);
    }
    this.viewportTimers.clear();
    this.pendingViewports.clear();
  }

  private disposeListeners(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }

  private async cleanupFailedStart(): Promise<void> {
    await this.journal?.remove().catch(() => {});
    if (this.recordingDir) {
      const fs = await import('node:fs/promises');
      await fs.rm(this.recordingDir, { recursive: true, force: true }).catch(() => {});
    }
    this.resetInternalState();
  }

  private resetInternalState(): void {
    this.clearTimers();
    this.disposeListeners();
    this.options = undefined;
    this.recordingId = '';
    this.title = '';
    this.createdAt = '';
    this.startPerfNow = 0;
    this.recordingDir = '';
    this.journal = undefined;
    this.audioRecorder = undefined;
    this.audioEnabled = false;
    this.nextSeq = 0;
    this.initialActiveFileId = null;
    this.currentActiveFileId = null;
    this.uriToFileId.clear();
    this.files.clear();
    this.trackedFileIds.clear();
    this.preChangeSnapshots.clear();
    this.shadowContents.clear();
    this.lastSelectionByFile.clear();
    this.lastViewportByFile.clear();
    this.lastViewportEmitMs.clear();
    this.events.length = 0;
    this.markers.length = 0;
  }
}
