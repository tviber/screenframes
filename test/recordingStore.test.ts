import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDiffFrames } from '../src/core/diffEngine';
import { SCHEMA_VERSION, type RecordingDocument } from '../src/core/types';
import { EventJournal } from '../src/recorder/journal';
import {
  createRecordingFolderName,
  deleteRecording,
  ensureUniqueRecordingDir,
  listRecordings,
  loadRecording,
  resolveOutputDir,
  writeDiffFramesAtomic,
  writeRecordingAtomic
} from '../src/storage/recordingStore';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sf-store-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function sampleDoc(id: string, title: string, createdAt: string): RecordingDocument {
  return {
    schemaVersion: SCHEMA_VERSION,
    id,
    title,
    createdAt,
    durationMs: 1200,
    recordingScope: 'visited',
    editor: {
      name: 'Visual Studio Code',
      version: '1.90.0',
      extensionVersion: '0.1.0',
      platform: 'darwin'
    },
    initialActiveFileId: 'file-1',
    files: {
      'file-1': {
        fileId: 'file-1',
        path: 'src/app.ts',
        uri: 'file:///repo/src/app.ts',
        languageId: 'typescript',
        hljsLanguage: 'typescript',
        eol: '\n',
        capturedAtMs: 0,
        initialContent: 'console.log(1);\n',
        initialSha256: 'abc',
        initialLineCount: 2
      }
    },
    markers: [],
    events: [],
    stats: {
      eventCount: 0,
      changeEventCount: 0,
      fileCount: 1,
      markerCount: 0,
      verifiedReplay: true
    }
  };
}

describe('recordingStore and EventJournal', () => {
  it('resolves output directories across workspace, absolute, and globalStorage modes', () => {
    expect(resolveOutputDir('.screenframes', '/repo', '/global')).toBe(
      path.resolve('/repo', '.screenframes')
    );
    expect(resolveOutputDir('/custom/recordings', '/repo', '/global')).toBe(
      path.resolve('/custom/recordings')
    );
    expect(resolveOutputDir('.screenframes', undefined, '/global')).toBe(
      path.resolve('/global', 'recordings')
    );
  });

  it('creates readable folder slugs and deduplicates collisions', async () => {
    const date = new Date(2026, 10, 24, 16, 5, 12);
    expect(createRecordingFolderName(date, 'app.ts')).toBe('20261124-160512_app-ts');
    expect(createRecordingFolderName(date, '讲解 README.md')).toBe('20261124-160512_讲解-readme-md');

    const root = await makeTempDir();
    const d1 = await ensureUniqueRecordingDir(root, '20261124-160512_app-ts');
    const d2 = await ensureUniqueRecordingDir(root, '20261124-160512_app-ts');
    expect(path.basename(d1)).toBe('20261124-160512_app-ts');
    expect(path.basename(d2)).toBe('20261124-160512_app-ts-2');
  });

  it('atomically writes, lists newest-first, reloads, and deletes recordings', async () => {
    const root = await makeTempDir();
    const dirOld = await ensureUniqueRecordingDir(root, '20261124-100000_old');
    const dirNew = await ensureUniqueRecordingDir(root, '20261124-110000_new');
    await fs.mkdir(path.join(root, 'unrelated-dir'));
    await fs.writeFile(path.join(root, 'unrelated-dir', 'recording.json'), '{not valid json', 'utf8');

    const oldDoc = sampleDoc('old', 'old.ts', '2026-11-24T10:00:00.000Z');
    const newDoc = sampleDoc('new', 'new.md', '2026-11-24T11:00:00.000Z');
    newDoc.audio = {
      file: 'audio.wav',
      format: 'wav',
      codec: 'pcm_s16le',
      sampleRate: 48000,
      channels: 1,
      device: 'default',
      durationMs: 1200,
      startOffsetMs: 15
    };

    const oldPath = await writeRecordingAtomic(dirOld, oldDoc);
    const newPath = await writeRecordingAtomic(dirNew, newDoc);
    await fs.writeFile(path.join(dirNew, 'audio.wav'), Buffer.from('RIFF'));
    await writeDiffFramesAtomic(dirNew, buildDiffFrames(newDoc));

    const loaded = await loadRecording(newPath);
    expect(loaded.id).toBe('new');

    const list = await listRecordings(root);
    expect(list.map((i) => i.id)).toEqual(['new', 'old']);
    expect(list[0].hasAudio).toBe(true);
    expect(list[0].framesJsonPath).toBe(path.join(dirNew, 'frames.json'));
    expect(list[1].hasAudio).toBe(false);
    expect(list[1].recordingJsonPath).toBe(oldPath);

    await deleteRecording(dirOld);
    const listAfterDelete = await listRecordings(root);
    expect(listAfterDelete.map((i) => i.id)).toEqual(['new']);
  });

  it('appends events to EventJournal and cleans up on remove()', async () => {
    const root = await makeTempDir();
    const journalPath = path.join(root, 'events.jsonl');
    const journal = new EventJournal(journalPath);

    journal.append({ seq: 0, t: 10, type: 'doc.open', fileId: 'file-1' });
    journal.append({ seq: 1, t: 20, type: 'doc.save', fileId: 'file-1' });
    await journal.flushAndClose();

    const content = await fs.readFile(journalPath, 'utf8');
    const lines = content.trim().split('\n');
    expect(lines.length).toBe(2);
    expect(JSON.parse(lines[1]).type).toBe('doc.save');

    await journal.remove();
    await expect(fs.access(journalPath)).rejects.toThrow();
  });
});
