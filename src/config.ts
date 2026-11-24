import * as vscode from 'vscode';
import type { AudioFormat } from './core/types';

export interface ScreenFramesConfig {
  outputDir: string;
  recordingScope: 'visited' | 'activeFileOnly';
  recordAudio: boolean;
  ffmpegPath: string;
  audioDevice: string;
  audioFormat: AudioFormat;
  audioSampleRate: number;
  audioChannels: number;
  recordSelections: boolean;
  recordViewport: boolean;
  autoExportDiffFrames: boolean;
  diffFrameIdleGapMs: number;
}

const VALID_AUDIO_FORMATS = new Set<AudioFormat>(['wav', 'm4a', 'ogg', 'mp3']);

export function getConfig(): ScreenFramesConfig {
  const cfg = vscode.workspace.getConfiguration('screenframes');

  const rawScope = cfg.get<string>('recordingScope', 'visited');
  const recordingScope: 'visited' | 'activeFileOnly' =
    rawScope === 'activeFileOnly' ? 'activeFileOnly' : 'visited';

  const rawFormat = cfg.get<string>('audioFormat', 'wav') as AudioFormat;
  const audioFormat: AudioFormat = VALID_AUDIO_FORMATS.has(rawFormat) ? rawFormat : 'wav';

  const rawRate = cfg.get<number>('audioSampleRate', 48000);
  const audioSampleRate = [16000, 44100, 48000].includes(rawRate) ? rawRate : 48000;

  const rawChannels = cfg.get<number>('audioChannels', 1);
  const audioChannels = rawChannels === 2 ? 2 : 1;

  const rawIdleGap = cfg.get<number>('diffFrameIdleGapMs', 800);
  const diffFrameIdleGapMs =
    typeof rawIdleGap === 'number' && Number.isFinite(rawIdleGap)
      ? Math.max(100, Math.round(rawIdleGap))
      : 800;

  return {
    outputDir: cfg.get<string>('outputDir', '.screenframes').trim() || '.screenframes',
    recordingScope,
    recordAudio: cfg.get<boolean>('recordAudio', true),
    ffmpegPath: cfg.get<string>('ffmpegPath', '').trim(),
    audioDevice: cfg.get<string>('audioDevice', 'default').trim() || 'default',
    audioFormat,
    audioSampleRate,
    audioChannels,
    recordSelections: cfg.get<boolean>('recordSelections', true),
    recordViewport: cfg.get<boolean>('recordViewport', true),
    autoExportDiffFrames: cfg.get<boolean>('autoExportDiffFrames', true),
    diffFrameIdleGapMs
  };
}
