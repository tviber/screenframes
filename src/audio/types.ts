import type { AudioFormat } from '../core/types';

export type { AudioFormat };

export interface AudioDevice {
  id: string;
  name: string;
  isDefault?: boolean;
}

export interface AudioRecorderConfig {
  ffmpegPath: string;
  device: string;
  format: AudioFormat;
  sampleRate: number;
  channels: number;
  outputPath: string;
  onUnexpectedExit?: (error: Error) => void;
}

export interface AudioStartInfo {
  device: string;
  format: AudioFormat;
  sampleRate: number;
  channels: number;
  codec: string;
  outputPath: string;
}

export interface AudioStopResult {
  filePath: string;
  durationMs: number;
  sizeBytes: number;
  audioAnchorPerfNow?: number;
}

export interface IAudioRecorder {
  start(): Promise<AudioStartInfo>;
  stop(): Promise<AudioStopResult>;
  abort(): Promise<void>;
  getAudioAnchorPerfNow(): number | undefined;
}
