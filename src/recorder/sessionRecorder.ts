import * as path from 'node:path';
import * as vscode from 'vscode';
import { getCodecForFormat, resolveAudioDeviceForPlatform } from '../audio/ffmpegDiscovery';
import { SegmentedAudioRecorder } from '../audio/segmentedAudioRecorder';
import type { AudioStopResult } from '../audio/types';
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
  type RecordingSelection,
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
import { SessionClock } from './sessionClock';

export type SessionRecorderState = 'idle' | 'starting' | 'recording' | 'pausing' | 'paused' | 'resuming' | 'stopping';

export interface SessionStatusSnapshot {
  state: SessionRecorderState;
  elapsedMs: number;
  recordingDir?: string;
  fileCount: number;
  eventCount: number;
  markerCount: number;
  hasAudio: boolean;
  canResume: boolean;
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
  selection?: RecordingSelection;
  selectedDocuments?: readonly vscode.TextDocument[];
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
  private readonly clock = new SessionClock();
  private recordingDir = '';
  private audioRecorder?: SegmentedAudioRecorder;
  private stoppedDurationMs?: number;
  private captureEpoch = 0;
  private audioEnabled = false;
  private resolvedAudioDevice = 'default';
  private disposables: vscode.Disposable[] = [];
  private readonly pausedDocuments = new Map<string, vscode.TextDocument>();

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
      elapsedMs: this.clock.elapsed(),
      ...(this.recordingDir ? { recordingDir: this.recordingDir } : {}),
      fileCount: this.tracker.fileCount,
      eventCount: this.events.length,
      markerCount: this.markers.length,
      hasAudio: this.audioEnabled,
      canResume: this.state === 'paused' && this.stoppedDurationMs === undefined
    };
  }

  async start(options: SessionRecorderStartOptions): Promise<void> {
    if (this.state !== 'idle') {
      throw new Error(`Cannot start recording while state is '${this.state}'.`);
    }

    this.resetInternalState();
    this.options = options;
    this.setState('starting');

    try {
      const activeEditor = vscode.window.activeTextEditor;
      const activeDocEligible = activeEditor
        ? this.tracker.isEligible(activeEditor.document, options.outputDir) &&
          (!options.selection || this.isTrackable(activeEditor.document))
        : false;

      if (!options.selection && options.config.recordingScope === 'activeFileOnly' && !activeDocEligible) {
        throw new Error('Open and focus a code or Markdown file before starting.');
      }
      for (const doc of options.selectedDocuments ?? []) {
        if (!this.isTrackable(doc)) {
          throw new Error(`Cannot record ${doc.uri.toString()}. Choose a text file outside the recordings output folder.`);
        }
      }

      const activeTitleHint = activeEditor && activeDocEligible
        ? path.basename(toRecordedPath(activeEditor.document.uri.toString(), activeEditor.document.uri.fsPath, options.workspaceRoot))
        : options.selectedDocuments?.[0]
          ? path.basename(options.selectedDocuments[0].uri.fsPath)
          : options.workspaceName || 'session';
      const folderName = createRecordingFolderName(new Date(), activeTitleHint);
      this.recordingDir = await ensureUniqueRecordingDir(options.outputDir, folderName);
      this.recordingId = path.basename(this.recordingDir);
      this.title = activeTitleHint || this.recordingId;

      if (options.config.recordAudio && options.ffmpegPath) {
        this.resolvedAudioDevice = await resolveAudioDeviceForPlatform(options.ffmpegPath, options.config.audioDevice);
        this.audioRecorder = new SegmentedAudioRecorder({
          ffmpegPath: options.ffmpegPath,
          device: this.resolvedAudioDevice,
          format: options.config.audioFormat,
          sampleRate: DEFAULT_AUDIO_SAMPLE_RATE,
          channels: DEFAULT_AUDIO_CHANNELS,
          outputPath: path.join(this.recordingDir, `audio.${options.config.audioFormat}`),
          onUnexpectedExit: (err) => this.audioErrorEmitter.fire(err)
        });
        await this.audioRecorder.start();
        this.audioEnabled = true;
      }

      const now = performance.now();
      this.clock.start(now);
      this.audioRecorder?.alignStart(now);
      this.captureEpoch = now;
      this.createdAt = new Date().toISOString();

      for (const doc of vscode.workspace.textDocuments) {
        if (this.isTrackable(doc)) this.tracker.cacheSnapshotIfEligible(doc, options.outputDir);
      }
      // Selected files are captured even if never opened in an editor during the session.
      for (const doc of options.selectedDocuments ?? []) this.ensureEnrolled(doc, 0);
      if (activeEditor && activeDocEligible) {
        const { fileId } = this.tracker.enroll(activeEditor.document, 0, options.workspaceRoot);
        this.initialActiveFileId = fileId;
        this.currentActiveFileId = fileId;
        this.throttler.emitSelectionIfChanged(fileId, mapSelections(activeEditor.selections), 0);
        this.throttler.emitViewportIfChanged(fileId, mapVisibleRanges(activeEditor.visibleRanges), 0);
      } else if (options.selectedDocuments?.length) {
        this.initialActiveFileId = this.tracker.getFileId(options.selectedDocuments[0].uri.toString()) ?? null;
        this.currentActiveFileId = this.initialActiveFileId;
      }
      this.registerListeners();
      this.setState('recording');
    } catch (error) {
      await this.audioRecorder?.abort().catch(() => {});
      await this.cleanupFailedStart();
      this.setState('idle');
      throw error;
    }
  }

  async pause(): Promise<void> {
    if (this.state !== 'recording') throw new Error(`Cannot pause while state is '${this.state}'.`);
    const now = performance.now();
    this.clock.pause(now);
    this.throttler.flushAll();
    this.setState('pausing');
    try {
      await this.audioRecorder?.pause(now);
    } finally {
      this.setState('paused');
    }
  }

  async resume(): Promise<void> {
    if (this.state !== 'paused' || !this.options) throw new Error(`Cannot resume while state is '${this.state}'.`);
    // A failed save can be retried, but cannot be resumed after the listeners were disposed.
    if (this.stoppedDurationMs !== undefined) throw new Error('Saving failed. Use Stop Recording to retry saving this session.');
    this.setState('resuming');
    try {
      await this.audioRecorder?.start();
      const now = performance.now();
      this.clock.resume(now);
      this.audioRecorder?.alignStart(now);
      this.captureEpoch = now;
      const t = this.elapsedMs(now);
      this.throttler.clear();
      const documents = new Map(this.pausedDocuments);
      for (const doc of vscode.workspace.textDocuments) documents.set(doc.uri.toString(), doc);
      for (const doc of documents.values()) {
        if (!this.isTrackable(doc)) continue;
        const update = this.tracker.reconcile(doc);
        if (update) this.events.push({ seq: this.nextSeq++, t, type: 'doc.change', ...update });
      }
      this.pausedDocuments.clear();
      this.captureActiveEditor(vscode.window.activeTextEditor, t);
      this.setState('recording');
    } catch (error) {
      this.clock.pause();
      await this.audioRecorder?.pause(performance.now()).catch(() => {});
      this.setState('paused');
      throw error;
    }
  }

  addMarker(label: string, capturedAtPerfNow: number): MarkerSummary | undefined {
    if (this.state !== 'recording' || !this.options || capturedAtPerfNow < this.captureEpoch) {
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
    if ((this.state !== 'recording' && this.state !== 'paused') || !this.options) {
      throw new Error(`Cannot stop recording while state is '${this.state}'.`);
    }

    const stopPerfNow = performance.now();
    this.clock.pause(stopPerfNow);
    this.stoppedDurationMs ??= this.elapsedMs(stopPerfNow);
    this.setState('stopping');
    try {
      this.throttler.flushAll();
      this.disposeListeners();

      const recordingDir = this.recordingDir;
      const options = this.options;

      let audioResult: AudioStopResult | undefined;
      if (this.audioRecorder) {
        await this.audioRecorder.pause(stopPerfNow);
        audioResult = await this.audioRecorder.finish();
      }

      // Sort stably by timestamp in case a marker input prompt or throttle overlapped
      const sortedEvents = [...this.events].sort((a, b) => a.t - b.t || a.seq - b.seq);
      const sortedMarkers = [...this.markers].sort((a, b) => a.t - b.t);
      const lastEventT = sortedEvents.length > 0 ? sortedEvents[sortedEvents.length - 1].t : 0;
      const elapsedStopMs = this.stoppedDurationMs;
      const durationMs = Math.max(elapsedStopMs, audioResult?.durationMs ?? 0, lastEventT);

      let audioTrack: AudioTrackInfo | undefined;
      if (audioResult && this.audioEnabled) {
        audioTrack = {
          file: path.basename(audioResult.filePath),
          format: options.config.audioFormat,
          codec: getCodecForFormat(options.config.audioFormat),
          sampleRate: DEFAULT_AUDIO_SAMPLE_RATE,
          channels: DEFAULT_AUDIO_CHANNELS,
          device: this.resolvedAudioDevice,
          durationMs: audioResult.durationMs,
          startOffsetMs: 0,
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
        recordingScope: options.selection ? 'visited' : options.config.recordingScope,
        ...(options.selection ? { recordingSelection: options.selection } : {}),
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

      await this.audioRecorder?.cleanup();
      this.resetInternalState();
      this.setState('idle');

      return {
        recordingDir,
        recordingJsonPath,
        framesJsonPath,
        recording: draftDoc,
        diffFrames
      };
    } catch (error) {
      // Preserve the session and audio segments so Stop can retry after an IO/encoding failure.
      this.setState('paused');
      throw error;
    }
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
    return this.clock.elapsed(now);
  }

  private isTrackable(doc: vscode.TextDocument): boolean {
    if (!this.options) {
      return false;
    }
    return this.tracker.isTrackable(doc, this.options.outputDir, this.options.config.recordingScope, this.options.selection);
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
        if (this.isTrackable(doc)) this.tracker.cacheSnapshotIfEligible(doc, this.options.outputDir);
      }),

      vscode.workspace.onDidChangeTextDocument((event) => {
        if (['paused', 'pausing', 'resuming'].includes(this.state) && this.isTrackable(event.document)) {
          this.pausedDocuments.set(event.document.uri.toString(), event.document);
        }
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
        if (this.state === 'recording') this.captureActiveEditor(editor, this.elapsedMs());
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

  private captureActiveEditor(editor: vscode.TextEditor | undefined, t: number): void {
    const fileId = editor && this.isTrackable(editor.document)
      ? this.ensureEnrolled(editor.document, t) : null;
    if (this.currentActiveFileId !== fileId) {
      this.currentActiveFileId = fileId;
      this.events.push({ seq: this.nextSeq++, t, type: 'editor.active', fileId });
    }
    if (editor && fileId) {
      this.throttler.emitSelectionIfChanged(fileId, mapSelections(editor.selections), t);
      this.throttler.emitViewportIfChanged(fileId, mapVisibleRanges(editor.visibleRanges), t);
    }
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
    this.clock.reset();
    this.pausedDocuments.clear();
    this.stoppedDurationMs = undefined;
    this.captureEpoch = 0;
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
