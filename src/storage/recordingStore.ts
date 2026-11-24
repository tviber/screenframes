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

/**
 * Resolves the root recordings directory from configuration, workspace root, or fallback storage.
 */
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

/**
 * Creates a readable, filesystem-safe folder name such as `20261124-160512_app-ts`.
 */
export function createRecordingFolderName(date: Date, titleHint: string): string {
  const stamp = [
    date.getFullYear(),
    pad2(date.getMonth() + 1),
    pad2(date.getDate())
  ].join('') +
    '-' +
    [pad2(date.getHours()), pad2(date.getMinutes()), pad2(date.getSeconds())].join('');

  return `${stamp}_${sanitizeSlug(titleHint)}`;
}

/**
 * Creates a unique recording subdirectory under `outputDir` and returns its absolute path.
 */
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

export async function writeRecordingAtomic(
  recordingDir: string,
  doc: RecordingDocument
): Promise<string> {
  const filePath = path.join(recordingDir, 'recording.json');
  await writeJsonAtomic(filePath, doc);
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

    try {
      const doc = await loadRecording(recordingJsonPath);
      const framesCandidate = path.join(recordingDir, 'frames.json');
      const hasFrames = await exists(framesCandidate);

      let audioPath: string | undefined;
      if (doc.audio?.file) {
        const candidateAudio = path.join(recordingDir, doc.audio.file);
        if (await exists(candidateAudio)) {
          audioPath = candidateAudio;
        }
      }

      items.push({
        id: doc.id || entry.name,
        title: doc.title || entry.name,
        createdAt: doc.createdAt || '',
        durationMs: doc.durationMs ?? 0,
        fileCount: doc.stats?.fileCount ?? Object.keys(doc.files).length,
        markerCount: doc.stats?.markerCount ?? doc.markers?.length ?? 0,
        eventCount: doc.stats?.eventCount ?? doc.events.length,
        verifiedReplay: doc.stats?.verifiedReplay ?? false,
        hasAudio: Boolean(audioPath),
        audioFormat: doc.audio?.format,
        recordingDir,
        recordingJsonPath,
        ...(hasFrames ? { framesJsonPath: framesCandidate } : {}),
        ...(audioPath ? { audioPath } : {})
      });
    } catch {
      // Ignore corrupt or unrelated directories
    }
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
