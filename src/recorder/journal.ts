import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { RecordingEvent } from '../core/types';

/**
 * Crash-resilient NDJSON append-only journal written during an active recording session.
 * Removed once recording.json is atomically committed.
 */
export class EventJournal {
  private readonly journalPath: string;
  private writeChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(journalPath: string) {
    this.journalPath = journalPath;
  }

  append(event: RecordingEvent): void {
    if (this.closed) {
      return;
    }
    const line = JSON.stringify(event) + '\n';
    this.writeChain = this.writeChain
      .then(async () => {
        await fs.mkdir(path.dirname(this.journalPath), { recursive: true });
        await fs.appendFile(this.journalPath, line, 'utf8');
      })
      .catch(() => {
        // Keep journal errors non-fatal to live recording
      });
  }

  async flushAndClose(): Promise<void> {
    this.closed = true;
    await this.writeChain;
  }

  async remove(): Promise<void> {
    this.closed = true;
    await this.writeChain;
    await fs.rm(this.journalPath, { force: true }).catch(() => {});
  }
}
