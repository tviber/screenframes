import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { promisify } from 'node:util';
import type { AudioDevice, AudioFormat } from './types';

const execFileAsync = promisify(execFile);

const PLATFORM_FFMPEG_CANDIDATES: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/local/bin/ffmpeg'],
  linux: ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/snap/bin/ffmpeg'],
  win32: [
    'C:\\ffmpeg\\bin\\ffmpeg.exe',
    'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe'
  ]
};

async function verifyFfmpegExecutable(candidate: string): Promise<boolean> {
  try {
    await execFileAsync(candidate, ['-version'], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds a working ffmpeg executable path from user config, PATH, or platform defaults.
 */
export async function findFfmpegBinary(
  configuredPath?: string,
  platform: NodeJS.Platform = process.platform
): Promise<string | null> {
  const candidates: string[] = [];
  const trimmed = configuredPath?.trim();
  if (trimmed) {
    candidates.push(trimmed);
  }
  candidates.push('ffmpeg');
  for (const fallback of PLATFORM_FFMPEG_CANDIDATES[platform] ?? []) {
    if (!candidates.includes(fallback)) {
      candidates.push(fallback);
    }
  }

  for (const candidate of candidates) {
    if (await verifyFfmpegExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Parses `ffmpeg -f avfoundation -list_devices true -i ""` stderr output on macOS.
 */
export function parseAvfoundationDevices(stderr: string): AudioDevice[] {
  const devices: AudioDevice[] = [];
  let inAudioSection = false;

  for (const rawLine of stderr.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.includes('AVFoundation audio devices:')) {
      inAudioSection = true;
      continue;
    }
    if (line.includes('AVFoundation video devices:')) {
      inAudioSection = false;
      continue;
    }
    if (!inAudioSection) {
      continue;
    }
    if (line.includes('Error opening input') || line.includes('Error opening input files')) {
      break;
    }
    const match = line.match(/\[(\d+)\]\s+(.+)$/);
    if (match) {
      devices.push({
        id: match[1],
        name: match[2].trim()
      });
    }
  }

  return devices;
}

/**
 * Parses `ffmpeg -f dshow -list_devices true -i dummy` stderr output on Windows.
 */
export function parseDirectShowDevices(stderr: string): AudioDevice[] {
  const devices: AudioDevice[] = [];
  const seen = new Set<string>();
  let inAudioSection = false;

  for (const rawLine of stderr.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.includes('DirectShow audio devices')) {
      inAudioSection = true;
      continue;
    }
    if (line.includes('DirectShow video devices')) {
      inAudioSection = false;
      continue;
    }
    if (line.includes('Alternative name')) {
      continue;
    }

    const taggedAudioMatch = line.match(/"([^"]+)"\s+\(audio\)/i);
    if (taggedAudioMatch) {
      const name = taggedAudioMatch[1].trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        devices.push({ id: name, name });
      }
      continue;
    }

    if (inAudioSection && !/\(video\)/i.test(line)) {
      const sectionMatch = line.match(/"([^"]+)"/);
      if (sectionMatch) {
        const name = sectionMatch[1].trim();
        if (name && !seen.has(name)) {
          seen.add(name);
          devices.push({ id: name, name });
        }
      }
    }
  }

  return devices;
}

/**
 * Parses `pactl list short sources` output on Linux.
 * Filters out `.monitor` loopback sources unless no physical input sources exist.
 */
export function parsePulseSources(stdout: string): AudioDevice[] {
  const all: AudioDevice[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length >= 2) {
      const id = parts[1];
      all.push({
        id,
        name: id
      });
    }
  }

  const nonMonitor = all.filter((d) => !d.id.endsWith('.monitor'));
  return nonMonitor.length > 0 ? nonMonitor : all;
}

/**
 * Lists available microphone / audio input devices for the current platform.
 */
export async function listAudioDevices(
  ffmpegPath: string,
  platform: NodeJS.Platform = process.platform
): Promise<AudioDevice[]> {
  if (platform === 'darwin') {
    let stderr = '';
    try {
      const res = await execFileAsync(
        ffmpegPath,
        ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''],
        { timeout: 5000 }
      );
      stderr = res.stderr ?? '';
    } catch (err: unknown) {
      const execErr = err as { stderr?: string };
      stderr = execErr?.stderr ?? '';
    }
    return parseAvfoundationDevices(stderr);
  }

  if (platform === 'win32') {
    let stderr = '';
    try {
      const res = await execFileAsync(
        ffmpegPath,
        ['-hide_banner', '-f', 'dshow', '-list_devices', 'true', '-i', 'dummy'],
        { timeout: 5000 }
      );
      stderr = res.stderr ?? '';
    } catch (err: unknown) {
      const execErr = err as { stderr?: string };
      stderr = execErr?.stderr ?? '';
    }
    return parseDirectShowDevices(stderr);
  }

  if (platform === 'linux') {
    try {
      const res = await execFileAsync('pactl', ['list', 'short', 'sources'], { timeout: 3000 });
      const devices = parsePulseSources(res.stdout ?? '');
      if (devices.length > 0) {
        return devices;
      }
    } catch {
      // Fallback to PulseAudio default below
    }
    return [{ id: 'default', name: 'Default PulseAudio Input', isDefault: true }];
  }

  return [{ id: 'default', name: 'Default Audio Input', isDefault: true }];
}

export function getCodecForFormat(format: AudioFormat): string {
  switch (format) {
    case 'wav':
      return 'pcm_s16le';
    case 'm4a':
      return 'aac';
    case 'ogg':
      return 'opus';
    case 'mp3':
      return 'mp3';
  }
}

export interface BuildFfmpegArgsOptions {
  platform: NodeJS.Platform;
  device: string;
  format: AudioFormat;
  sampleRate: number;
  channels: number;
  outputPath: string;
}

/**
 * Resolves a configured audio device identifier for the target platform.
 * On Windows, DirectShow has no literal "default" device, so we resolve it
 * to the first detected audio input device.
 */
export async function resolveAudioDeviceForPlatform(
  ffmpegPath: string,
  configuredDevice: string,
  platform: NodeJS.Platform = process.platform,
  discoverDevices: (ffmpeg: string, plat: NodeJS.Platform) => Promise<AudioDevice[]> = listAudioDevices
): Promise<string> {
  const trimmed = configuredDevice?.trim() || 'default';
  if (platform !== 'win32' || trimmed.toLowerCase() !== 'default') {
    return trimmed;
  }

  const devices = await discoverDevices(ffmpegPath, platform);
  if (devices.length === 0) {
    throw new Error(
      'No Windows DirectShow microphone was found. Connect a microphone or run "ScreenFrames: Select Microphone" to pick a device.'
    );
  }
  return devices[0].id;
}

/**
 * Builds cross-platform FFmpeg arguments for microphone capture.
 * Output options (-ac, -ar, -c:a) are always placed AFTER -i so FFmpeg
 * resamples cleanly from any microphone's native hardware rate.
 * Does NOT pass -nostdin so graceful shutdown via 'q\n' works reliably.
 */
export function buildFfmpegArgs(options: BuildFfmpegArgsOptions): string[] {
  const args: string[] = ['-hide_banner', '-nostats', '-progress', 'pipe:1'];
  const device = options.device?.trim() || 'default';

  switch (options.platform) {
    case 'darwin':
      args.push('-f', 'avfoundation', '-i', `:${device}`);
      break;
    case 'linux':
      args.push('-f', 'pulse', '-i', device);
      break;
    case 'win32':
      if (device.toLowerCase() === 'default') {
        throw new Error(
          'DirectShow on Windows does not support "default" as a device name. Resolve or select a specific microphone first.'
        );
      }
      args.push('-f', 'dshow', '-i', `audio=${device}`);
      break;
    default:
      throw new Error(`Unsupported platform for FFmpeg microphone recording: ${options.platform}`);
  }

  args.push('-ac', String(options.channels), '-ar', String(options.sampleRate));

  switch (options.format) {
    case 'wav':
      args.push('-c:a', 'pcm_s16le', '-f', 'wav');
      break;
    case 'm4a':
      args.push('-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart');
      break;
    case 'ogg':
      args.push('-c:a', 'libopus', '-b:a', '96k');
      break;
    case 'mp3':
      args.push('-c:a', 'libmp3lame', '-b:a', '128k');
      break;
  }

  args.push('-y', options.outputPath);
  return args;
}

/**
 * Parses a RIFF/WAVE header buffer by walking chunks (handling LIST/INFO chunks before `data`)
 * and returns the audio duration in milliseconds.
 */
export function readWavDurationMsFromBuffer(
  buf: Buffer,
  totalFileSizeBytes?: number
): number | undefined {
  if (buf.length < 12) {
    return undefined;
  }
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return undefined;
  }

  let byteRate = 0;
  let dataSize: number | undefined;
  let dataStartOffset: number | undefined;
  let offset = 12;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const chunkDataStart = offset + 8;

    if (chunkId === 'fmt ' && chunkDataStart + 16 <= buf.length) {
      const channels = buf.readUInt16LE(chunkDataStart + 2);
      const sampleRate = buf.readUInt32LE(chunkDataStart + 4);
      byteRate = buf.readUInt32LE(chunkDataStart + 8);
      const bitsPerSample = buf.readUInt16LE(chunkDataStart + 14);
      if (byteRate === 0 && channels > 0 && sampleRate > 0 && bitsPerSample > 0) {
        byteRate = sampleRate * channels * (bitsPerSample / 8);
      }
    } else if (chunkId === 'data') {
      dataSize = chunkSize;
      dataStartOffset = chunkDataStart;
      break;
    }

    const paddedSize = chunkSize + (chunkSize % 2);
    offset = chunkDataStart + paddedSize;
  }

  if (byteRate <= 0) {
    return undefined;
  }

  if (dataSize !== undefined && dataSize > 0 && dataSize !== 0xffffffff) {
    return Math.round((dataSize / byteRate) * 1000);
  }

  if (
    totalFileSizeBytes !== undefined &&
    dataStartOffset !== undefined &&
    totalFileSizeBytes > dataStartOffset
  ) {
    return Math.round(((totalFileSizeBytes - dataStartOffset) / byteRate) * 1000);
  }

  return undefined;
}

/**
 * Reads the RIFF/WAVE chunks of a WAV file and computes exact duration in milliseconds.
 */
export async function readWavDurationMs(filePath: string): Promise<number | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    const stat = await fs.stat(filePath);
    handle = await fs.open(filePath, 'r');
    const readLen = Math.min(4096, stat.size);
    const buf = Buffer.alloc(readLen);
    await handle.read(buf, 0, readLen, 0);
    return readWavDurationMsFromBuffer(buf, stat.size);
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}
