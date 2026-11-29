import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { FfmpegAudioRecorder } from './ffmpegRecorder';
import type { AudioRecorderConfig, AudioStopResult, IAudioRecorder } from './types';

const execFileAsync = promisify(execFile);

interface Segment {
  result: AudioStopResult;
  startPerfNow: number;
  durationMs: number;
}

/** Close the microphone while paused; stitch PCM segments into one aligned audio track. */
export class SegmentedAudioRecorder {
  private current?: IAudioRecorder;
  private segmentStart = 0;
  private segmentNumber = 0;
  private readonly segments: Segment[] = [];
  private readonly directory: string;

  constructor(
    private readonly config: AudioRecorderConfig,
    private readonly createRecorder: (config: AudioRecorderConfig) => IAudioRecorder =
      (config) => new FfmpegAudioRecorder(config)
  ) {
    this.directory = path.join(path.dirname(config.outputPath), '.audio-segments');
  }

  async start(): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true });
    const recorder = this.createRecorder({
      ...this.config,
      format: 'wav',
      outputPath: path.join(this.directory, `capture-${this.segmentNumber++}.wav`)
    });
    try {
      await recorder.start();
      this.current = recorder;
    } catch (error) {
      await recorder.abort().catch(() => {});
      throw error;
    }
  }

  alignStart(now: number): void {
    this.segmentStart = now;
  }

  async pause(now: number): Promise<void> {
    if (!this.current) return;
    const result = await this.current.stop();
    this.segments.push({ result, startPerfNow: this.segmentStart, durationMs: Math.max(0, now - this.segmentStart) });
    this.current = undefined;
  }

  async finish(): Promise<AudioStopResult> {
    const list: string[] = [];
    let durationMs = 0;
    for (const [index, segment] of this.segments.entries()) {
      if (segment.durationMs < 1) continue;
      const filename = `aligned-${index}.wav`;
      const offset = (segment.result.audioAnchorPerfNow ?? segment.startPerfNow) - segment.startPerfNow;
      // Trim microphone warmup/shutdown, preserve initial delays as silence, and pad early exits.
      const filters = [
        `atrim=start=${Math.max(0, -offset) / 1000}`,
        'asetpts=PTS-STARTPTS',
        `adelay=${Math.max(0, Math.round(offset))}:all=1`,
        'apad',
        `atrim=duration=${segment.durationMs / 1000}`
      ].join(',');
      await execFileAsync(this.config.ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        '-i', segment.result.filePath, '-af', filters,
        '-ac', String(this.config.channels), '-ar', String(this.config.sampleRate),
        '-c:a', 'pcm_s16le', path.join(this.directory, filename)
      ], { timeout: 120_000 });
      list.push(`file '${filename}'`);
      durationMs += segment.durationMs;
    }
    const listPath = path.join(this.directory, 'segments.txt');
    await fs.writeFile(listPath, `${list.join('\n')}\n`);
    const codecArgs: Record<AudioRecorderConfig['format'], string[]> = {
      wav: ['-c:a', 'pcm_s16le'],
      m4a: ['-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart'],
      ogg: ['-c:a', 'libopus', '-b:a', '96k'],
      mp3: ['-c:a', 'libmp3lame', '-b:a', '128k']
    };
    const inputArgs = list.length
      ? ['-f', 'concat', '-safe', '1', '-i', listPath]
      : ['-f', 'lavfi', '-i', `anullsrc=r=${this.config.sampleRate}:cl=mono`, '-t', '0.001'];
    await execFileAsync(this.config.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      ...inputArgs, ...codecArgs[this.config.format], this.config.outputPath
    ], { timeout: 120_000 });
    const { size } = await fs.stat(this.config.outputPath);
    return { filePath: this.config.outputPath, durationMs: Math.round(durationMs), sizeBytes: size };
  }

  async cleanup(): Promise<void> {
    await fs.rm(this.directory, { recursive: true, force: true }).catch(() => {});
  }

  async abort(): Promise<void> {
    await this.current?.abort();
    this.current = undefined;
  }
}
