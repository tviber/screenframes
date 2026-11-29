/** Monotonic recording time, excluding pauses and microphone startup/shutdown. */
export class SessionClock {
  private spans: { start: number; end?: number }[] = [];

  start(now = performance.now()): void {
    this.spans = [{ start: now }];
  }

  pause(now = performance.now()): void {
    const span = this.spans.at(-1);
    if (span && span.end === undefined) span.end = now;
  }

  resume(now = performance.now()): void {
    if (this.spans.at(-1)?.end !== undefined) this.spans.push({ start: now });
  }

  elapsed(now = performance.now()): number {
    return Math.max(0, Math.round(this.spans.reduce((total, span) =>
      total + Math.max(0, Math.min(now, span.end ?? now) - span.start), 0)));
  }

  reset(): void {
    this.spans = [];
  }
}
