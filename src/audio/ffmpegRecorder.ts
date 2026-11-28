import { spawn, type ChildProcessByStdio } from 'node:child_process';
import * as fs from 'node:fs/promises';
import type { Readable, Writable } from 'node:stream';
import {
  buildFfmpegArgs,
  getCodecForFormat,
  readWavDurationMs
} from './ffmpegDiscovery';
import type {
  AudioRecorderConfig,
  AudioStartInfo,
  AudioStopResult,
  IAudioRecorder
} from './types';

const STARTUP_TIMEOUT_MS = 8000;
const GRACEFUL_QUIT_TIMEOUT_MS = 3000;
const SIGINT_TIMEOUT_MS = 1500;

type FfmpegProcess = ChildProcessByStdio<Writable, Readable, Readable>;

export class FfmpegAudioRecorder implements IAudioRecorder {
  private readonly config: AudioRecorderConfig;
  private readonly platform: NodeJS.Platform;
  private proc: FfmpegProcess | null = null;
  private spawnPerfNow = 0;
  private audioAnchorPerfNow: number | undefined;
  private lastOutTimeUs = 0;
  private stderrLines: string[] = [];
  private exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | null = null;
  private stopping = false;
  private aborted = false;

  constructor(config: AudioRecorderConfig, platform: NodeJS.Platform = process.platform) {
    this.config = config;
    this.platform = platform;
  }

  getAudioAnchorPerfNow(): number | undefined {
    return this.audioAnchorPerfNow;
  }

  start(): Promise<AudioStartInfo> {
    if (this.proc) {
      return Promise.reject(new Error('Audio recorder has already been started.'));
    }

    const args = buildFfmpegArgs({
      platform: this.platform,
      device: this.config.device,
      format: this.config.format,
      sampleRate: this.config.sampleRate,
      channels: this.config.channels,
      outputPath: this.config.outputPath
    });

    this.spawnPerfNow = performance.now();
    this.stopping = false;
    this.aborted = false;

    const proc = spawn(this.config.ffmpegPath, args, {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.proc = proc;

    let stdoutRemainder = '';
    let stderrRemainder = '';

    return new Promise<AudioStartInfo>((resolve, reject) => {
      let settled = false;
      let startupTimer: NodeJS.Timeout | undefined;

      const finishResolve = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (startupTimer) {
          clearTimeout(startupTimer);
        }
        resolve({
          device: this.config.device,
          format: this.config.format,
          sampleRate: this.config.sampleRate,
          channels: this.config.channels,
          codec: getCodecForFormat(this.config.format),
          outputPath: this.config.outputPath
        });
      };

      const finishReject = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        if (startupTimer) {
          clearTimeout(startupTimer);
        }
        reject(err);
      };

      startupTimer = setTimeout(() => {
        void this.abort().finally(() => {
          finishReject(
            new Error(
              `Timed out after ${STARTUP_TIMEOUT_MS}ms waiting for FFmpeg microphone stream to start. ${this.formatStderrHint()}`
            )
          );
        });
      }, STARTUP_TIMEOUT_MS);

      this.exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => {
          proc.once('exit', (code, signal) => {
            this.proc = null;
            resolveExit({ code, signal });
            if (!settled) {
              finishReject(
                new Error(
                  `FFmpeg exited early during startup (code=${code ?? 'null'}, signal=${signal ?? 'null'}). ${this.formatStderrHint()}`
                )
              );
            } else if (!this.stopping && !this.aborted) {
              const hint = this.formatStderrHint();
              this.config.onUnexpectedExit?.(
                new Error(
                  `FFmpeg stopped unexpectedly during recording (code=${code ?? 'null'}, signal=${signal ?? 'null'}).${hint ? ` ${hint}` : ''}`
                )
              );
            }
          });
        }
      );

      proc.once('error', (err) => {
        this.proc = null;
        if (!settled) {
          finishReject(new Error(`Failed to spawn FFmpeg (${this.config.ffmpegPath}): ${err.message}`));
        }
      });

      // Ignore broken pipe if ffmpeg closes stdin while we write 'q'
      proc.stdin.on('error', () => {});

      proc.stdout.on('data', (chunk: Buffer) => {
        stdoutRemainder += chunk.toString('utf8');
        const lines = stdoutRemainder.split(/\r?\n/);
        stdoutRemainder = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          const match = trimmed.match(/^(?:out_time_us|out_time_ms)=(\d+)$/);
          if (match) {
            const us = Number(match[1]);
            if (Number.isFinite(us)) {
              if (us > 0 && this.audioAnchorPerfNow === undefined) {
                this.audioAnchorPerfNow = performance.now() - us / 1000;
              }
              this.lastOutTimeUs = us;
              finishResolve();
            }
          }
        }
      });

      proc.stderr.on('data', (chunk: Buffer) => {
        stderrRemainder += chunk.toString('utf8');
        const lines = stderrRemainder.split(/\r?\n/);
        stderrRemainder = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) {
            this.stderrLines.push(trimmed);
            if (this.stderrLines.length > 25) {
              this.stderrLines.shift();
            }
            if (
              trimmed.includes('Press [q] to stop') ||
              trimmed.includes('Stream mapping:')
            ) {
              finishResolve();
            }
          }
        }
      });
    });
  }

  async stop(): Promise<AudioStopResult> {
    this.stopping = true;
    const proc = this.proc;
    const exitPromise = this.exitPromise;

    if (proc && exitPromise) {
      try {
        if (!proc.stdin.destroyed && proc.stdin.writable) {
          proc.stdin.write('q\n');
        }
      } catch {
        // Ignore write failures on already-closing stdin
      }

      const exitedGracefully = await waitWithTimeout(exitPromise, GRACEFUL_QUIT_TIMEOUT_MS);
      if (!exitedGracefully && this.proc) {
        try {
          this.proc.kill('SIGINT');
        } catch {
          // Ignore kill errors
        }
        const exitedSigint = await waitWithTimeout(exitPromise, SIGINT_TIMEOUT_MS);
        if (!exitedSigint && this.proc) {
          try {
            this.proc.kill('SIGKILL');
          } catch {
            // Ignore kill errors
          }
          await waitWithTimeout(exitPromise, 1000);
        }
      }
    }

    let sizeBytes = 0;
    try {
      const stat = await fs.stat(this.config.outputPath);
      sizeBytes = stat.size;
    } catch {
      sizeBytes = 0;
    }

    let durationMs = 0;
    if (this.config.format === 'wav') {
      const wavDuration = await readWavDurationMs(this.config.outputPath);
      if (wavDuration !== undefined) {
        durationMs = wavDuration;
      }
    }
    if (durationMs === 0 && this.lastOutTimeUs > 0) {
      durationMs = Math.round(this.lastOutTimeUs / 1000);
    }
    if (durationMs === 0 && !this.aborted) {
      const anchor = this.audioAnchorPerfNow ?? this.spawnPerfNow;
      durationMs = Math.max(0, Math.round(performance.now() - anchor));
    }

    return {
      filePath: this.config.outputPath,
      durationMs,
      sizeBytes,
      ...(this.audioAnchorPerfNow !== undefined
        ? { audioAnchorPerfNow: this.audioAnchorPerfNow }
        : {})
    };
  }

  async abort(): Promise<void> {
    this.stopping = true;
    this.aborted = true;
    const proc = this.proc;
    const exitPromise = this.exitPromise;
    if (!proc) {
      return;
    }

    try {
      proc.kill('SIGKILL');
    } catch {
      // Ignore kill failures
    }

    if (exitPromise) {
      await waitWithTimeout(exitPromise, 1000);
    }
    this.proc = null;
  }

  private formatStderrHint(): string {
    const tail = this.stderrLines.slice(-6).join(' | ');
    let hint = tail ? `FFmpeg output: ${tail}` : '';
    if (
      this.platform === 'darwin' &&
      /avfoundation|input\/output error|not permitted|permission|denied/i.test(tail)
    ) {
      hint +=
        ' On macOS, verify Microphone permission is granted to Visual Studio Code in System Settings -> Privacy & Security -> Microphone.';
    }
    return hint.trim();
  }
}

async function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
