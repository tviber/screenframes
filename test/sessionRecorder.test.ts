import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionRecorder } from '../src/recorder/sessionRecorder';
import { RecordingReplayer } from '../src/core/replayer';
import type { ScreenFramesConfig } from '../src/config';

const host = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown) => void>();
  return {
    handlers,
    listen: (name: string) => (handler: (event: unknown) => void) => {
      handlers.set(name, handler);
      return { dispose: () => handlers.delete(name) };
    },
    documents: [] as vscode.TextDocument[],
    editor: undefined as vscode.TextEditor | undefined
  };
});

const audio = vi.hoisted(() => ({
  start: vi.fn(), pause: vi.fn(), alignStart: vi.fn(), finish: vi.fn(), cleanup: vi.fn(), abort: vi.fn()
}));
vi.mock('../src/audio/segmentedAudioRecorder', () => ({
  SegmentedAudioRecorder: class {
    start = audio.start;
    pause = audio.pause;
    alignStart = audio.alignStart;
    finish = audio.finish;
    cleanup = audio.cleanup;
    abort = audio.abort;
  }
}));

vi.mock('vscode', () => ({
  EventEmitter: class {
    event = () => ({ dispose() {} });
    fire() {}
    dispose() {}
  },
  EndOfLine: { CRLF: 2 },
  TextDocumentChangeReason: { Undo: 1, Redo: 2 },
  TextEditorSelectionChangeKind: { Keyboard: 1, Mouse: 2, Command: 3 },
  env: { appName: 'Test VS Code' }, version: '1.85.0',
  workspace: {
    get textDocuments() { return host.documents; },
    onDidOpenTextDocument: host.listen('open'),
    onDidChangeTextDocument: host.listen('change'),
    onDidSaveTextDocument: host.listen('save')
  },
  window: {
    get activeTextEditor() { return host.editor; },
    onDidChangeActiveTextEditor: host.listen('active'),
    onDidChangeTextEditorSelection: host.listen('selection'),
    onDidChangeTextEditorVisibleRanges: host.listen('viewport')
  }
}));

function document(name: string, content: string) {
  let text = content;
  const doc = {
    uri: { scheme: 'file', fsPath: name, toString: () => `file://${name}` },
    languageId: 'typescript', eol: 1, getText: () => text
  } as vscode.TextDocument;
  host.documents.push(doc);
  return {
    doc,
    edit(value: string) {
      text = value;
      // Deliberately incomplete changes exercise the recorder's full-snapshot recovery.
      host.handlers.get('change')?.({ document: doc, contentChanges: [{
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        rangeOffset: 0, rangeLength: 0, text: ''
      }] });
    }
  };
}

const config: ScreenFramesConfig = {
  outputDir: '.screenframes', recordingScope: 'visited', recordAudio: false,
  ffmpegPath: '', audioDevice: 'default', audioFormat: 'wav', diffFrameIdleGapMs: 800
};

describe('SessionRecorder selection and pause lifecycle', () => {
  let directory: string;
  let recorder: SessionRecorder;
  let now: number;
  beforeEach(async () => {
    vi.resetAllMocks();
    audio.start.mockResolvedValue(undefined);
    audio.pause.mockResolvedValue(undefined);
    audio.cleanup.mockResolvedValue(undefined);
    audio.abort.mockResolvedValue(undefined);
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'screenframes-session-'));
    recorder = new SessionRecorder();
    host.documents = [];
    host.editor = undefined;
    now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
  });
  afterEach(async () => {
    recorder.dispose();
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it('captures all selected files, ignores others, and reconciles edits only at resume', async () => {
    const a = document('/work/a.ts', 'const a = 1;');
    const b = document('/work/b.ts', 'const b = 1;');
    const outside = document('/work/private.ts', 'private');
    await recorder.start({ config, outputDir: directory, extensionVersion: '0.1.1',
      selection: { kind: 'files', fileUris: [a.doc.uri.toString(), b.doc.uri.toString()] },
      selectedDocuments: [a.doc, b.doc] });
    outside.edit('should not appear');
    now = 1100;
    a.edit('const a = 2;');
    await recorder.pause();
    const count = recorder.getStatusSnapshot().eventCount;
    now = 5100;
    b.edit('const b = 20;');
    b.edit('const b = 30;');
    host.documents = [a.doc, outside.doc]; // Saved/closed while paused must still reconcile.
    expect(recorder.getStatusSnapshot()).toMatchObject({ elapsedMs: 1000, eventCount: count });
    expect(recorder.addMarker('ignored', now)).toBeUndefined();
    now = 9100;
    await recorder.resume();
    expect(recorder.addMarker('stale prompt', 500)).toBeUndefined();
    now = 10100;
    a.edit('const a = 3;');
    const { recording, diffFrames } = await recorder.stop();
    expect(recording.durationMs).toBe(2000);
    expect(recording.stats).toMatchObject({ fileCount: 2, changeEventCount: 3, verifiedReplay: true });
    expect(Object.values(recording.files).map((file) => file.initialContent)).toEqual(['const a = 1;', 'const b = 1;']);
    const replay = new RecordingReplayer(recording).getStateAt(recording.durationMs);
    expect(Object.values(replay.files).map((file) => file.content)).toEqual(['const a = 3;', 'const b = 30;']);
    expect(diffFrames.durationMs).toBe(2000);
    expect(recording.events.filter((e) => e.type === 'doc.change').map((e) => e.t)).toEqual([1000, 1000, 2000]);
    expect(recorder.getState()).toBe('idle');
  });

  it('stops while paused without including paused edits or waiting time', async () => {
    const a = document('/work/a.ts', 'before');
    await recorder.start({ config, outputDir: directory, extensionVersion: '0.1.1',
      selection: { kind: 'files', fileUris: [a.doc.uri.toString()] }, selectedDocuments: [a.doc] });
    now = 1100;
    await recorder.pause();
    now = 50000;
    a.edit('paused edit');
    const { recording } = await recorder.stop();
    expect(recording.durationMs).toBe(1000);
    expect(recording.stats.changeEventCount).toBe(0);
    expect(recording.stats.verifiedReplay).toBe(true);
  });

  it('tracks only the selected workspace and supports starting without an active editor', async () => {
    const inside = document('/work/app/a.ts', 'a');
    const outside = document('/work/other/b.ts', 'b');
    await recorder.start({ config, outputDir: directory, extensionVersion: '0.1.1',
      selection: { kind: 'workspace', workspaceUri: 'file:///work/app' } });
    outside.edit('ignored');
    inside.edit('tracked');
    const { recording } = await recorder.stop();
    expect(recording.stats).toMatchObject({ fileCount: 1, verifiedReplay: true });
    expect(Object.values(recording.files)[0].initialContent).toBe('a');
  });

  it('recovers from startup failure and rejects overlapping state transitions', async () => {
    const file = document(path.join(directory, 'recording.json'), 'output');
    await expect(recorder.start({ config, outputDir: directory, extensionVersion: '0.1.1',
      selection: { kind: 'files', fileUris: [file.doc.uri.toString()] }, selectedDocuments: [file.doc]
    })).rejects.toThrow('Cannot record');
    expect(recorder.getState()).toBe('idle');
    await recorder.start({ config, outputDir: directory, extensionVersion: '0.1.1' });
    const pause = recorder.pause();
    await expect(recorder.pause()).rejects.toThrow('Cannot pause');
    await pause;
    await recorder.resume();
    await expect(recorder.resume()).rejects.toThrow('Cannot resume');
    await recorder.stop();
  });

  it('retains a session for save retry after an output failure', async () => {
    await recorder.start({ config, outputDir: directory, extensionVersion: '0.1.1' });
    const sessionDir = recorder.getStatusSnapshot().recordingDir!;
    await fs.rm(sessionDir, { recursive: true });
    await fs.writeFile(sessionDir, 'blocked directory');
    await expect(recorder.stop()).rejects.toThrow();
    expect(recorder.getStatusSnapshot()).toMatchObject({ state: 'paused', canResume: false });
    await fs.rm(sessionDir);
    await fs.mkdir(sessionDir);
    const result = await recorder.stop();
    expect(result.recording.stats.verifiedReplay).toBe(true);
    expect(recorder.getState()).toBe('idle');
  });

  it('excludes microphone setup/shutdown and pauses from the audio and code timeline', async () => {
    audio.start.mockImplementation(async () => { now += 500; });
    audio.pause.mockImplementation(async () => { now += 200; });
    audio.finish.mockResolvedValue({ filePath: '/audio.wav', durationMs: 2000, sizeBytes: 192044 });
    await recorder.start({ config: { ...config, recordAudio: true, audioDevice: 'test-device' },
      ffmpegPath: 'ffmpeg', outputDir: directory, extensionVersion: '0.1.1' });
    expect(audio.alignStart).toHaveBeenLastCalledWith(600);
    now = 1600;
    await recorder.pause();
    expect(audio.pause).toHaveBeenLastCalledWith(1600);
    expect(recorder.getStatusSnapshot().elapsedMs).toBe(1000);
    now = 10000;
    await recorder.resume();
    expect(audio.alignStart).toHaveBeenLastCalledWith(10500);
    now = 11500;
    const { recording } = await recorder.stop();
    expect(audio.start).toHaveBeenCalledTimes(2);
    expect(recording.durationMs).toBe(2000);
    expect(recording.audio).toMatchObject({ durationMs: 2000, startOffsetMs: 0 });
    expect(audio.cleanup).toHaveBeenCalledOnce();
  });

  it('keeps a failed microphone resume paused and allows retrying or stopping', async () => {
    await recorder.start({ config: { ...config, recordAudio: true, audioDevice: 'test-device' },
      ffmpegPath: 'ffmpeg', outputDir: directory, extensionVersion: '0.1.1' });
    now = 1100;
    await recorder.pause();
    audio.start.mockRejectedValueOnce(new Error('microphone unavailable'));
    now = 10000;
    await expect(recorder.resume()).rejects.toThrow('microphone unavailable');
    expect(recorder.getStatusSnapshot()).toMatchObject({ state: 'paused', elapsedMs: 1000, canResume: true });
    await recorder.resume();
    expect(recorder.getState()).toBe('recording');
    now = 11000;
    audio.finish.mockResolvedValue({ filePath: '/audio.wav', durationMs: 2000, sizeBytes: 192044 });
    const { recording } = await recorder.stop();
    expect(recording.durationMs).toBe(2000);
  });
});
