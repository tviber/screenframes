import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { findFfmpegBinary } from '../src/audio/ffmpegDiscovery';
import { SegmentedAudioRecorder } from '../src/audio/segmentedAudioRecorder';
import type { AudioFormat, AudioRecorderConfig } from '../src/audio/types';

const execFileAsync = promisify(execFile);
const ffmpeg = await findFfmpegBinary();
let directory: string | undefined;
afterEach(async () => {
  if (directory) await fs.rm(directory, { recursive: true, force: true });
});

describe.skipIf(!ffmpeg)('segmented audio with real FFmpeg', () => {
  it.each<AudioFormat>(['wav', 'm4a', 'ogg', 'mp3'])('aligns multiple captures and exports %s without paused time', async (format) => {
    const executable = ffmpeg!;
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'screenframes-audio-'));
    const config: AudioRecorderConfig = {
      ffmpegPath: executable, device: 'synthetic', format, sampleRate: 48000,
      channels: 1, outputPath: path.join(directory, `audio.${format}`)
    };
    let count = 0;
    const recorder = new SegmentedAudioRecorder(config, (segmentConfig) => {
      const index = count++;
      // First stream has 100ms warmup; second starts 50ms late after a long pause.
      const anchor = index === 0 ? 900 : 10050;
      return {
        async start() {
          await execFileAsync(executable, ['-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', `sine=frequency=${index === 0 ? 440 : 880}:sample_rate=48000`,
            '-t', '0.8', '-c:a', 'pcm_s16le', segmentConfig.outputPath]);
          return { ...segmentConfig, codec: 'pcm_s16le' };
        },
        async stop() {
          return { filePath: segmentConfig.outputPath, durationMs: 800,
            sizeBytes: (await fs.stat(segmentConfig.outputPath)).size, audioAnchorPerfNow: anchor };
        },
        async abort() {},
        getAudioAnchorPerfNow: () => anchor
      };
    });
    await recorder.start();
    recorder.alignStart(1000);
    await recorder.pause(1400);
    await recorder.start();
    recorder.alignStart(10000);
    await recorder.pause(10300);
    const result = await recorder.finish();
    expect(result.durationMs).toBe(700);
    expect(result.sizeBytes).toBeGreaterThan(100);
    // Decode the actual output; verify duration and the silence inserted for late startup.
    const decodedPath = path.join(directory, 'decoded.pcm');
    await execFileAsync(executable, ['-hide_banner', '-loglevel', 'error', '-y',
      '-i', result.filePath, '-f', 's16le', '-ac', '1', '-ar', '48000', decodedPath]);
    const pcm = await fs.readFile(decodedPath);
    expect(Math.abs(pcm.length / 96 - 700)).toBeLessThan(30);
    const energy = (startMs: number, endMs: number) => {
      let sum = 0;
      for (let sample = startMs * 48; sample < endMs * 48; sample++) sum += Math.abs(pcm.readInt16LE(sample * 2));
      return sum / ((endMs - startMs) * 48);
    };
    expect(energy(100, 200)).toBeGreaterThan(1000);
    expect(energy(415, 430)).toBeLessThan(100);
    expect(energy(500, 600)).toBeGreaterThan(1000);
    await recorder.cleanup();
    await expect(fs.stat(path.join(directory, '.audio-segments'))).rejects.toThrow();
  });
});
