import type { LineRange, SelectionRange } from '../core/types';

function selectionsEqual(a: readonly SelectionRange[], b: readonly SelectionRange[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const sa = a[i];
    const sb = b[i];
    if (
      sa.anchor.line !== sb.anchor.line ||
      sa.anchor.character !== sb.anchor.character ||
      sa.active.line !== sb.active.line ||
      sa.active.character !== sb.active.character ||
      Boolean(sa.isReversed) !== Boolean(sb.isReversed)
    ) {
      return false;
    }
  }
  return true;
}

function lineRangesEqual(a: readonly LineRange[], b: readonly LineRange[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i].startLine !== b[i].startLine || a[i].endLine !== b[i].endLine) {
      return false;
    }
  }
  return true;
}

export interface ThrottledEventCallbacks {
  onSelection: (
    fileId: string,
    selections: SelectionRange[],
    t: number,
    kind?: 'keyboard' | 'mouse' | 'command'
  ) => void;
  onViewport: (fileId: string, ranges: LineRange[], t: number) => void;
}

export class EventThrottler {
  private readonly callbacks: ThrottledEventCallbacks;
  private readonly lastSelectionByFile = new Map<string, SelectionRange[]>();
  private readonly lastViewportByFile = new Map<string, LineRange[]>();

  private readonly selectionTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingSelections = new Map<
    string,
    { kind?: 'keyboard' | 'mouse' | 'command'; selections: SelectionRange[]; t: number }
  >();

  private readonly viewportTimers = new Map<string, NodeJS.Timeout>();
  private readonly lastViewportEmitMs = new Map<string, number>();
  private readonly pendingViewports = new Map<string, { ranges: LineRange[]; t: number }>();

  constructor(callbacks: ThrottledEventCallbacks) {
    this.callbacks = callbacks;
  }

  emitSelectionIfChanged(
    fileId: string,
    selections: SelectionRange[],
    t: number,
    kind?: 'keyboard' | 'mouse' | 'command'
  ): void {
    const existingTimer = this.selectionTimers.get(fileId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.selectionTimers.delete(fileId);
    }
    this.pendingSelections.delete(fileId);

    const prev = this.lastSelectionByFile.get(fileId);
    if (prev && selectionsEqual(prev, selections)) {
      return;
    }
    this.lastSelectionByFile.set(fileId, selections);
    this.callbacks.onSelection(fileId, selections, t, kind);
  }

  scheduleMouseSelection(fileId: string, selections: SelectionRange[], t: number): void {
    this.pendingSelections.set(fileId, { kind: 'mouse', selections, t });
    if (!this.selectionTimers.has(fileId)) {
      const timer = setTimeout(() => {
        this.selectionTimers.delete(fileId);
        this.flushSelectionForFile(fileId);
      }, 50);
      this.selectionTimers.set(fileId, timer);
    }
  }

  emitViewportIfChanged(fileId: string, ranges: LineRange[], t: number): void {
    const prev = this.lastViewportByFile.get(fileId);
    if (prev && lineRangesEqual(prev, ranges)) {
      return;
    }
    this.lastViewportByFile.set(fileId, ranges);
    this.callbacks.onViewport(fileId, ranges, t);
  }

  recordViewport(fileId: string, ranges: LineRange[], t: number, nowPerf: number): void {
    const lastEmit = this.lastViewportEmitMs.get(fileId) ?? -Infinity;
    if (nowPerf - lastEmit >= 100 && !this.viewportTimers.has(fileId)) {
      this.lastViewportEmitMs.set(fileId, nowPerf);
      this.emitViewportIfChanged(fileId, ranges, t);
      return;
    }

    this.pendingViewports.set(fileId, { ranges, t });
    if (!this.viewportTimers.has(fileId)) {
      const waitMs = Math.max(10, 100 - (nowPerf - lastEmit));
      const timer = setTimeout(() => {
        this.viewportTimers.delete(fileId);
        this.flushViewportForFile(fileId);
      }, waitMs);
      this.viewportTimers.set(fileId, timer);
    }
  }

  flushAll(): void {
    for (const [fileId, timer] of this.selectionTimers.entries()) {
      clearTimeout(timer);
      this.selectionTimers.delete(fileId);
      this.flushSelectionForFile(fileId);
    }
    for (const [fileId, timer] of this.viewportTimers.entries()) {
      clearTimeout(timer);
      this.viewportTimers.delete(fileId);
      this.flushViewportForFile(fileId);
    }
  }

  clear(): void {
    for (const timer of this.selectionTimers.values()) {
      clearTimeout(timer);
    }
    this.selectionTimers.clear();
    this.pendingSelections.clear();

    for (const timer of this.viewportTimers.values()) {
      clearTimeout(timer);
    }
    this.viewportTimers.clear();
    this.pendingViewports.clear();

    this.lastSelectionByFile.clear();
    this.lastViewportByFile.clear();
    this.lastViewportEmitMs.clear();
  }

  private flushSelectionForFile(fileId: string): void {
    const pending = this.pendingSelections.get(fileId);
    if (!pending) {
      return;
    }
    this.pendingSelections.delete(fileId);
    const prev = this.lastSelectionByFile.get(fileId);
    if (prev && selectionsEqual(prev, pending.selections)) {
      return;
    }
    this.lastSelectionByFile.set(fileId, pending.selections);
    this.callbacks.onSelection(fileId, pending.selections, pending.t, pending.kind);
  }

  private flushViewportForFile(fileId: string): void {
    const pending = this.pendingViewports.get(fileId);
    if (!pending) {
      return;
    }
    this.pendingViewports.delete(fileId);
    this.lastViewportEmitMs.set(fileId, performance.now());
    this.emitViewportIfChanged(fileId, pending.ranges, pending.t);
  }
}
