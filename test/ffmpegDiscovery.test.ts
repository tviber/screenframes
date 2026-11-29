import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildFfmpegArgs,
  parseAvfoundationDevices,
  parseDirectShowDevices,
  parsePulseSources,
  readWavDurationMs,
  readWavDurationMsFromBuffer,
  resolveAudioDeviceForPlatform
} from '../src/audio/ffmpegDiscovery';

function createWavBufferWithListChunk(options: {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  durationMs: number;
}): Buffer {
  const byteRate = options.sampleRate * options.channels * (options.bitsPerSample / 8);
  const dataSize = Math.round((byteRate * options.durationMs) / 1000);
  const blockAlign = options.channels * (options.bitsPerSample / 8);

  const fmtChunk = Buffer.alloc(24);
  fmtChunk.write('fmt ', 0, 'ascii');
  fmtChunk.writeUInt32LE(16, 4);
  fmtChunk.writeUInt16LE(1, 8); // PCM
  fmtChunk.writeUInt16LE(options.channels, 10);
  fmtChunk.writeUInt32LE(options.sampleRate, 12);
  fmtChunk.writeUInt32LE(byteRate, 16);
  fmtChunk.writeUInt16LE(blockAlign, 20);
  fmtChunk.writeUInt16LE(options.bitsPerSample, 22);

  // Simulate FFmpeg writing an INFO/LIST metadata chunk before `data`
  const listPayload = Buffer.from('INFOLAVF61.7.100', 'ascii'); // 16 bytes
  const listChunk = Buffer.alloc(8 + listPayload.length);
  listChunk.write('LIST', 0, 'ascii');
  listChunk.writeUInt32LE(listPayload.length, 4);
  listPayload.copy(listChunk, 8);

  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'ascii');
  dataHeader.writeUInt32LE(dataSize, 4);

  const riffSize = 4 + fmtChunk.length + listChunk.length + dataHeader.length + dataSize;
  const riffHeader = Buffer.alloc(12);
  riffHeader.write('RIFF', 0, 'ascii');
  riffHeader.writeUInt32LE(riffSize, 4);
  riffHeader.write('WAVE', 8, 'ascii');

  return Buffer.concat([riffHeader, fmtChunk, listChunk, dataHeader, Buffer.alloc(dataSize)]);
}

describe('ffmpegDiscovery', () => {
  it('parses macOS AVFoundation audio devices from stderr', () => {
    const sampleStderr = `
[AVFoundation indev @ 0x141804770] AVFoundation video devices:
[AVFoundation indev @ 0x141804770] [0] FaceTime HD Camera
[AVFoundation indev @ 0x141804770] [1] Capture screen 0
[AVFoundation indev @ 0x141804770] AVFoundation audio devices:
[AVFoundation indev @ 0x141804770] [0] MacBook Pro Microphone
[AVFoundation indev @ 0x141804770] [1] External USB Mic
Error opening input file .
`;
    expect(parseAvfoundationDevices(sampleStderr)).toEqual([
      { id: '0', name: 'MacBook Pro Microphone' },
      { id: '1', name: 'External USB Mic' }
    ]);
  });

  it('parses Windows DirectShow audio devices and ignores Alternative names', () => {
    const sampleStderr = `
[dshow @ 0x000] "OBS Virtual Camera" (video)
[dshow @ 0x000]   Alternative name "@device_sw_..."
[dshow @ 0x000] "Microphone (Realtek Audio)" (audio)
[dshow @ 0x000]   Alternative name "@device_cm_..."
[dshow @ 0x000] DirectShow audio devices
[dshow @ 0x000]  "Blue Yeti Stereo"
[dshow @ 0x000]     Alternative name "@device_cm_blue"
`;
    expect(parseDirectShowDevices(sampleStderr)).toEqual([
      { id: 'Microphone (Realtek Audio)', name: 'Microphone (Realtek Audio)' },
      { id: 'Blue Yeti Stereo', name: 'Blue Yeti Stereo' }
    ]);
  });

  it('parses Linux PulseAudio sources and prefers non-monitor inputs', () => {
    const sampleStdout = [
      '0\talsa_output.pci.analog-stereo.monitor\tmodule-alsa-card.c\ts16le 2ch 48000Hz\tIDLE',
      '1\talsa_input.usb-mic.mono-fallback\tmodule-alsa-card.c\ts16le 1ch 48000Hz\tRUNNING'
    ].join('\n');

    expect(parsePulseSources(sampleStdout)).toEqual([
      { id: 'alsa_input.usb-mic.mono-fallback', name: 'alsa_input.usb-mic.mono-fallback' }
    ]);

    const onlyMonitor = '0\talsa_output.pci.monitor\tmodule\ts16le\tIDLE';
    expect(parsePulseSources(onlyMonitor)).toEqual([
      { id: 'alsa_output.pci.monitor', name: 'alsa_output.pci.monitor' }
    ]);
  });

  it('places -ac/-ar/-c:a after -i, omits -nostdin, and includes -progress pipe:1', () => {
    const darwinWav = buildFfmpegArgs({
      platform: 'darwin',
      device: 'default',
      format: 'wav',
      sampleRate: 48000,
      channels: 1,
      outputPath: '/tmp/audio.wav'
    });

    expect(darwinWav).not.toContain('-nostdin');
    expect(darwinWav).toContain('pipe:1');
    const inputIdx = darwinWav.indexOf('-i');
    expect(inputIdx).toBeGreaterThan(-1);
    expect(darwinWav[inputIdx + 1]).toBe(':default');
    expect(darwinWav.indexOf('-ar')).toBeGreaterThan(inputIdx);
    expect(darwinWav.indexOf('-ac')).toBeGreaterThan(inputIdx);
    expect(darwinWav.indexOf('-c:a')).toBeGreaterThan(inputIdx);
    expect(darwinWav[darwinWav.length - 1]).toBe('/tmp/audio.wav');

    const winM4a = buildFfmpegArgs({
      platform: 'win32',
      device: 'Blue Yeti',
      format: 'm4a',
      sampleRate: 44100,
      channels: 2,
      outputPath: 'C:\\rec\\audio.m4a'
    });
    expect(winM4a).toContain('audio=Blue Yeti');
    expect(winM4a).toContain('aac');

    expect(() =>
      buildFfmpegArgs({
        platform: 'win32',
        device: 'default',
        format: 'wav',
        sampleRate: 48000,
        channels: 1,
        outputPath: 'C:\\rec\\audio.wav'
      })
    ).toThrow(/DirectShow/i);
  });

  it('resolves Windows default microphone to the first discovered DirectShow device', async () => {
    const resolved = await resolveAudioDeviceForPlatform('ffmpeg', 'default', 'win32', async () => [
      { id: 'Microphone (Realtek Audio)', name: 'Microphone (Realtek Audio)' },
      { id: 'Blue Yeti', name: 'Blue Yeti' }
    ]);
    expect(resolved).toBe('Microphone (Realtek Audio)');

    await expect(
      resolveAudioDeviceForPlatform('ffmpeg', 'default', 'win32', async () => [])
    ).rejects.toThrow(/No Windows DirectShow microphone/i);

    const macDefault = await resolveAudioDeviceForPlatform('ffmpeg', 'default', 'darwin');
    expect(macDefault).toBe('default');
  });

  it('walks RIFF chunks to compute exact WAV duration even when LIST/INFO precedes data', async () => {
    const wavBuf = createWavBufferWithListChunk({
      sampleRate: 48000,
      channels: 1,
      bitsPerSample: 16,
      durationMs: 2500
    });

    expect(readWavDurationMsFromBuffer(wavBuf)).toBe(2500);

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-wav-'));
    try {
      const wavPath = path.join(tmpDir, 'test.wav');
      await fs.writeFile(wavPath, wavBuf);
      expect(await readWavDurationMs(wavPath)).toBe(2500);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
