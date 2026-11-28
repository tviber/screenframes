import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AudioFormat, DiffFramesDocument, RecordingDocument } from '../core/types';

export interface RecordingSummaryItem {
  id: string;
  title: string;
  createdAt: string;
  durationMs: number;
  fileCount: number;
  markerCount: number;
  eventCount: number;
  verifiedReplay: boolean;
  hasAudio: boolean;
  audioFormat?: AudioFormat;
  recordingDir: string;
  recordingJsonPath: string;
  framesJsonPath?: string;
  audioPath?: string;
}

interface RecordingMetaFile {
  id: string;
  title: string;
  createdAt: string;
  durationMs: number;
  fileCount: number;
  markerCount: number;
  eventCount: number;
  verifiedReplay: boolean;
  audioFile?: string;
  audioFormat?: AudioFormat;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function sanitizeSlug(titleHint: string): string {
  const baseName = titleHint.split(/[\\/]/).pop() ?? titleHint;
  const normalized = baseName
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return normalized || 'session';
}

export function resolveOutputDir(
  configuredOutputDir: string,
  workspaceRoot?: string,
  globalStoragePath?: string
): string {
  const trimmed = configuredOutputDir.trim() || '.screenframes';
  if (path.isAbsolute(trimmed)) {
    return path.resolve(trimmed);
  }
  if (workspaceRoot) {
    return path.resolve(workspaceRoot, trimmed);
  }
  if (globalStoragePath) {
    return path.resolve(globalStoragePath, 'recordings');
  }
  return path.resolve(os.tmpdir(), 'screenframes-recordings');
}

export function createRecordingFolderName(date: Date, titleHint: string): string {
  const stamp =
    [date.getFullYear(), pad2(date.getMonth() + 1), pad2(date.getDate())].join('') +
    '-' +
    [pad2(date.getHours()), pad2(date.getMinutes()), pad2(date.getSeconds())].join('');

  return `${stamp}_${sanitizeSlug(titleHint)}`;
}

export async function ensureUniqueRecordingDir(
  outputDir: string,
  folderName: string
): Promise<string> {
  await fs.mkdir(outputDir, { recursive: true });
  let candidate = path.join(outputDir, folderName);
  let suffix = 2;

  while (true) {
    try {
      await fs.access(candidate);
      candidate = path.join(outputDir, `${folderName}-${suffix}`);
      suffix++;
    } catch {
      await fs.mkdir(candidate, { recursive: true });
      return candidate;
    }
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

function buildMetaFromRecording(doc: RecordingDocument): RecordingMetaFile {
  return {
    id: doc.id,
    title: doc.title,
    createdAt: doc.createdAt,
    durationMs: doc.durationMs ?? 0,
    fileCount: doc.stats?.fileCount ?? Object.keys(doc.files).length,
    markerCount: doc.stats?.markerCount ?? doc.markers?.length ?? 0,
    eventCount: doc.stats?.eventCount ?? doc.events.length,
    verifiedReplay: doc.stats?.verifiedReplay ?? false,
    ...(doc.audio?.file ? { audioFile: doc.audio.file } : {}),
    ...(doc.audio?.format ? { audioFormat: doc.audio.format } : {})
  };
}

export async function writeRecordingAtomic(
  recordingDir: string,
  doc: RecordingDocument
): Promise<string> {
  const filePath = path.join(recordingDir, 'recording.json');
  await writeJsonAtomic(filePath, doc);
  // Sidecar metadata lets the sidebar list recordings without parsing full event streams
  await writeJsonAtomic(path.join(recordingDir, 'meta.json'), buildMetaFromRecording(doc));
  return filePath;
}

export async function writeDiffFramesAtomic(
  recordingDir: string,
  framesDoc: DiffFramesDocument
): Promise<string> {
  const filePath = path.join(recordingDir, 'frames.json');
  await writeJsonAtomic(filePath, framesDoc);
  return filePath;
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function loadRecording(recordingJsonPath: string): Promise<RecordingDocument> {
  const raw = await fs.readFile(recordingJsonPath, 'utf8');
  const parsed = JSON.parse(raw) as RecordingDocument;
  if (!parsed || typeof parsed !== 'object' || !parsed.files || !Array.isArray(parsed.events)) {
    throw new Error(`Invalid ScreenFrames recording file: ${recordingJsonPath}`);
  }
  return parsed;
}

export async function loadDiffFramesIfExists(
  recordingDir: string
): Promise<DiffFramesDocument | undefined> {
  const framesPath = path.join(recordingDir, 'frames.json');
  if (!(await exists(framesPath))) {
    return undefined;
  }
  try {
    const raw = await fs.readFile(framesPath, 'utf8');
    const parsed = JSON.parse(raw) as DiffFramesDocument;
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.frames)) {
      return parsed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function readMetaOrFallback(
  recordingDir: string,
  recordingJsonPath: string
): Promise<RecordingMetaFile | undefined> {
  const metaPath = path.join(recordingDir, 'meta.json');
  if (await exists(metaPath)) {
    try {
      const raw = await fs.readFile(metaPath, 'utf8');
      const parsed = JSON.parse(raw) as RecordingMetaFile;
      if (parsed && typeof parsed === 'object' && typeof parsed.title === 'string') {
        return parsed;
      }
    } catch {
      // Fall back to recording.json if meta.json is corrupt
    }
  }

  try {
    const doc = await loadRecording(recordingJsonPath);
    return buildMetaFromRecording(doc);
  } catch {
    return undefined;
  }
}

export async function listRecordings(outputDir: string): Promise<RecordingSummaryItem[]> {
  let entries;
  try {
    entries = await fs.readdir(outputDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const items: RecordingSummaryItem[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const recordingDir = path.join(outputDir, entry.name);
    const recordingJsonPath = path.join(recordingDir, 'recording.json');
    if (!(await exists(recordingJsonPath))) {
      continue;
    }

    const meta = await readMetaOrFallback(recordingDir, recordingJsonPath);
    if (!meta) {
      continue;
    }

    const framesCandidate = path.join(recordingDir, 'frames.json');
    const hasFrames = await exists(framesCandidate);

    let audioPath: string | undefined;
    if (meta.audioFile) {
      const candidateAudio = path.join(recordingDir, meta.audioFile);
      if (await exists(candidateAudio)) {
        audioPath = candidateAudio;
      }
    }

    items.push({
      id: meta.id || entry.name,
      title: meta.title || entry.name,
      createdAt: meta.createdAt || '',
      durationMs: meta.durationMs ?? 0,
      fileCount: meta.fileCount ?? 0,
      markerCount: meta.markerCount ?? 0,
      eventCount: meta.eventCount ?? 0,
      verifiedReplay: meta.verifiedReplay ?? false,
      hasAudio: Boolean(audioPath),
      audioFormat: meta.audioFormat,
      recordingDir,
      recordingJsonPath,
      ...(hasFrames ? { framesJsonPath: framesCandidate } : {}),
      ...(audioPath ? { audioPath } : {})
    });
  }

  items.sort((a, b) => {
    const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (!Number.isNaN(timeDiff) && timeDiff !== 0) {
      return timeDiff;
    }
    return b.recordingDir.localeCompare(a.recordingDir);
  });

  return items;
}

export async function deleteRecording(recordingDir: string): Promise<void> {
  await fs.rm(recordingDir, { recursive: true, force: true });
}
