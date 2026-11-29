import * as path from 'node:path';
import * as vscode from 'vscode';
import { getCodecForFormat, resolveAudioDeviceForPlatform } from '../audio/ffmpegDiscovery';
import { FfmpegAudioRecorder } from '../audio/ffmpegRecorder';
import type { AudioStopResult, IAudioRecorder } from '../audio/types';
import {
  DEFAULT_AUDIO_CHANNELS,
  DEFAULT_AUDIO_SAMPLE_RATE,
  type ScreenFramesConfig
} from '../config';
import { buildDiffFrames } from '../core/diffEngine';
import { verifyRecordingReplay } from '../core/replayer';
import {
  SCHEMA_VERSION,
  type AudioTrackInfo,
  type DiffFramesDocument,
  type LineRange,
  type MarkerSummary,
  type RecordingDocument,
  type RecordingEvent,
  type SelectionRange
} from '../core/types';
import {
  createRecordingFolderName,
  ensureUniqueRecordingDir,
  writeDiffFramesAtomic,
  writeRecordingAtomic
} from '../storage/recordingStore';
import { toRecordedPath } from './documentFilter';
import { DocumentTracker } from './documentTracker';
import { EventThrottler } from './eventThrottler';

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
  framesJsonPath: string;
  recording: RecordingDocument;
  diffFrames: DiffFramesDocument;
}

export interface SessionRecorderStartOptions {
  config: ScreenFramesConfig;
  outputDir: string;
  workspaceName?: string;
  workspaceRoot?: string;
  extensionVersion: string;
  ffmpegPath?: string;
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
  private readonly audioErrorEmitter = new vscode.EventEmitter<Error>();
  readonly onDidAudioError = this.audioErrorEmitter.event;

  private readonly tracker = new DocumentTracker();
  private readonly throttler: EventThrottler;

  private options?: SessionRecorderStartOptions;
  private recordingId = '';
  private title = '';
  private createdAt = '';
  private startPerfNow = 0;
  private recordingDir = '';
  private audioRecorder?: IAudioRecorder;
  private audioEnabled = false;
  private resolvedAudioDevice = 'default';
  private disposables: vscode.Disposable[] = [];

  private nextSeq = 0;
  private initialActiveFileId: string | null = null;
  private currentActiveFileId: string | null = null;
  private readonly events: RecordingEvent[] = [];
  private readonly markers: MarkerSummary[] = [];

  constructor() {
    this.throttler = new EventThrottler({
      onSelection: (fileId, selections, t, kind) => {
        this.events.push({
          seq: this.nextSeq++,
          t,
          type: 'editor.selection',
          fileId,
          ...(kind ? { kind } : {}),
          selections
        });
      },
      onViewport: (fileId, visibleRanges, t) => {
        this.events.push({
          seq: this.nextSeq++,
          t,
          type: 'editor.viewport',
          fileId,
          visibleRanges
        });
      }
    });
  }

  getState(): SessionRecorderState {
    return this.state;
  }

  getStatusSnapshot(): SessionStatusSnapshot {
    return {
      state: this.state,
      ...(this.state === 'recording' ? { startPerfNow: this.startPerfNow } : {}),
      ...(this.recordingDir ? { recordingDir: this.recordingDir } : {}),
      fileCount: this.tracker.fileCount,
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
    const activeDocEligible = activeEditor
      ? this.tracker.isEligible(activeEditor.document, options.outputDir)
      : false;

    if (options.config.recordingScope === 'activeFileOnly' && !activeDocEligible) {
      this.setState('idle');
      throw new Error(
        'Recording scope is set to "activeFileOnly", so please open and focus a code or Markdown file before starting.'
      );
    }

    const now = new Date();
    const activeTitleHint =
      activeEditor && activeDocEligible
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

    if (options.config.recordAudio && options.ffmpegPath) {
      const audioOutputPath = path.join(this.recordingDir, `audio.${options.config.audioFormat}`);
      let recorder: FfmpegAudioRecorder | undefined;
      try {
        const resolvedDevice = await resolveAudioDeviceForPlatform(
          options.ffmpegPath,
          options.config.audioDevice
        );
        this.resolvedAudioDevice = resolvedDevice;
        recorder = new FfmpegAudioRecorder({
          ffmpegPath: options.ffmpegPath,
          device: resolvedDevice,
          format: options.config.audioFormat,
          sampleRate: DEFAULT_AUDIO_SAMPLE_RATE,
          channels: DEFAULT_AUDIO_CHANNELS,
          outputPath: audioOutputPath,
          onUnexpectedExit: (err) => {
            if (this.state === 'recording') {
              this.audioErrorEmitter.fire(err);
            }
          }
        });
        await recorder.start();
        this.audioRecorder = recorder;
        this.audioEnabled = true;
      } catch (err) {
        await recorder?.abort().catch(() => {});
        await this.cleanupFailedStart();
        this.setState('idle');
        throw err;
      }
    }

    this.startPerfNow = performance.now();
    this.createdAt = new Date().toISOString();

    for (const doc of vscode.workspace.textDocuments) {
      this.tracker.cacheSnapshotIfEligible(doc, options.outputDir);
    }

    if (activeEditor && activeDocEligible) {
      const { fileId } = this.tracker.enroll(activeEditor.document, 0, options.workspaceRoot);
      this.initialActiveFileId = fileId;
      this.currentActiveFileId = fileId;

      this.throttler.emitSelectionIfChanged(fileId, mapSelections(activeEditor.selections), 0);
      this.throttler.emitViewportIfChanged(fileId, mapVisibleRanges(activeEditor.visibleRanges), 0);
    }

    this.registerListeners();
    this.setState('recording');
  }

  addMarker(label: string, capturedAtPerfNow: number): MarkerSummary | undefined {
    if (this.state !== 'recording' || !this.options) {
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

    if (activeEditor && this.isTrackable(activeEditor.document)) {
      fileId =
        this.tracker.getFileId(activeEditor.document.uri.toString()) ??
        this.currentActiveFileId ??
        undefined;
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
    this.events.push({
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
    this.throttler.flushAll();
    this.disposeListeners();

    const stopPerfNow = performance.now();
    const recordingDir = this.recordingDir;
    const options = this.options;

    let audioResult: AudioStopResult | undefined;
    if (this.audioRecorder) {
      audioResult = await this.audioRecorder.stop();
    }

    // Sort stably by timestamp in case a marker input prompt or throttle overlapped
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
        sampleRate: DEFAULT_AUDIO_SAMPLE_RATE,
        channels: DEFAULT_AUDIO_CHANNELS,
        device: this.resolvedAudioDevice,
        durationMs: audioResult.durationMs,
        startOffsetMs,
        sizeBytes: audioResult.sizeBytes
      };
    }

    const { filesRecord, expectedFinals } = this.tracker.finalizeFiles();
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

    draftDoc.stats.verifiedReplay = verifyRecordingReplay(draftDoc, expectedFinals).ok;

    const recordingJsonPath = await writeRecordingAtomic(recordingDir, draftDoc);
    const diffFrames = buildDiffFrames(draftDoc, {
      idleGapMs: options.config.diffFrameIdleGapMs
    });
    const framesJsonPath = await writeDiffFramesAtomic(recordingDir, diffFrames);

    this.resetInternalState();
    this.setState('idle');

    return {
      recordingDir,
      recordingJsonPath,
      framesJsonPath,
      recording: draftDoc,
      diffFrames
    };
  }

  dispose(): void {
    this.throttler.clear();
    this.disposeListeners();
    if (this.audioRecorder) {
      void this.audioRecorder.abort();
      this.audioRecorder = undefined;
    }
    this.statusEmitter.dispose();
    this.audioErrorEmitter.dispose();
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

  private isTrackable(doc: vscode.TextDocument): boolean {
    if (!this.options) {
      return false;
    }
    return this.tracker.isTrackable(doc, this.options.outputDir, this.options.config.recordingScope);
  }

  private ensureEnrolled(doc: vscode.TextDocument, t: number): string {
    const { fileId, isNew } = this.tracker.enroll(doc, t, this.options?.workspaceRoot);
    if (isNew) {
      this.events.push({
        seq: this.nextSeq++,
        t,
        type: 'doc.open',
        fileId
      });
    }
    return fileId;
  }

  private registerListeners(): void {
    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        if (this.state !== 'recording' || !this.options) {
          return;
        }
        this.tracker.cacheSnapshotIfEligible(doc, this.options.outputDir);
      }),

      vscode.workspace.onDidChangeTextDocument((event) => {
        if (this.state !== 'recording' || event.contentChanges.length === 0) {
          return;
        }
        if (!this.isTrackable(event.document)) {
          return;
        }

        const t = this.elapsedMs();
        const fileId = this.ensureEnrolled(event.document, t);
        const changes = this.tracker.applyChange(
          fileId,
          event.contentChanges,
          event.document.getText()
        );

        let reason: 'undo' | 'redo' | undefined;
        if (event.reason === vscode.TextDocumentChangeReason.Undo) {
          reason = 'undo';
        } else if (event.reason === vscode.TextDocumentChangeReason.Redo) {
          reason = 'redo';
        }

        this.events.push({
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
        if (this.state !== 'recording') {
          return;
        }
        const t = this.elapsedMs();

        if (!editor) {
          if (vscode.window.visibleTextEditors.length === 0 && this.currentActiveFileId !== null) {
            this.currentActiveFileId = null;
            this.events.push({
              seq: this.nextSeq++,
              t,
              type: 'editor.active',
              fileId: null
            });
          }
          return;
        }

        if (!this.isTrackable(editor.document)) {
          return;
        }

        const fileId = this.ensureEnrolled(editor.document, t);
        if (this.currentActiveFileId !== fileId) {
          this.currentActiveFileId = fileId;
          this.events.push({
            seq: this.nextSeq++,
            t,
            type: 'editor.active',
            fileId
          });
        }

        this.throttler.emitSelectionIfChanged(fileId, mapSelections(editor.selections), t);
        this.throttler.emitViewportIfChanged(fileId, mapVisibleRanges(editor.visibleRanges), t);
      }),

      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (this.state !== 'recording' || !this.isTrackable(event.textEditor.document)) {
          return;
        }

        const t = this.elapsedMs();
        const fileId = this.ensureEnrolled(event.textEditor.document, t);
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
          this.throttler.scheduleMouseSelection(fileId, sels, t);
        } else {
          this.throttler.emitSelectionIfChanged(fileId, sels, t, kind);
        }
      }),

      vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
        if (this.state !== 'recording' || !this.isTrackable(event.textEditor.document)) {
          return;
        }

        const nowPerf = performance.now();
        const t = this.elapsedMs(nowPerf);
        const fileId = this.ensureEnrolled(event.textEditor.document, t);
        this.throttler.recordViewport(fileId, mapVisibleRanges(event.visibleRanges), t, nowPerf);
      }),

      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (this.state !== 'recording' || !this.isTrackable(doc)) {
          return;
        }
        const t = this.elapsedMs();
        const fileId = this.ensureEnrolled(doc, t);
        this.events.push({
          seq: this.nextSeq++,
          t,
          type: 'doc.save',
          fileId
        });
      })
    );
  }

  private disposeListeners(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }

  private async cleanupFailedStart(): Promise<void> {
    if (this.recordingDir) {
      const fs = await import('node:fs/promises');
      await fs.rm(this.recordingDir, { recursive: true, force: true }).catch(() => {});
    }
    this.resetInternalState();
  }

  private resetInternalState(): void {
    this.throttler.clear();
    this.tracker.reset();
    this.disposeListeners();
    this.options = undefined;
    this.recordingId = '';
    this.title = '';
    this.createdAt = '';
    this.startPerfNow = 0;
    this.recordingDir = '';
    this.audioRecorder = undefined;
    this.audioEnabled = false;
    this.resolvedAudioDevice = 'default';
    this.nextSeq = 0;
    this.initialActiveFileId = null;
    this.currentActiveFileId = null;
    this.events.length = 0;
    this.markers.length = 0;
  }
}
