import hljs from 'highlight.js/lib/common';
import { RecordingReplayer } from '../../core/replayer';
import type {
  DiffFrame,
  DiffFramesDocument,
  RecordingDocument
} from '../../core/types';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
};

interface LoadMessage {
  type: 'load';
  recording: RecordingDocument;
  diffFrames: DiffFramesDocument;
  audioSrc?: string;
}

interface DiffFramesUpdatedMessage {
  type: 'diffFramesUpdated';
  diffFrames: DiffFramesDocument;
}

type HostMessage = LoadMessage | DiffFramesUpdatedMessage;

const vscodeApi = acquireVsCodeApi();

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTimeMs(ms: number): string {
  const clamped = Math.max(0, ms);
  const totalSeconds = Math.floor(clamped / 1000);
  const tenths = Math.floor((clamped % 1000) / 100);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${tenths}`;
}

/**
 * Highlights a full source string with highlight.js and splits it into per-line HTML
 * while balancing open <span> tags across line breaks.
 */
function highlightLinesHtml(code: string, hljsLanguage: string): string[] {
  let highlighted: string;
  if (hljsLanguage && hljsLanguage !== 'plaintext' && hljs.getLanguage(hljsLanguage)) {
    highlighted = hljs.highlight(code, { language: hljsLanguage, ignoreIllegals: true }).value;
  } else {
    highlighted = escapeHtml(code);
  }

  const lines: string[] = [];
  const openSpanStack: string[] = [];
  let currentLine = '';
  let i = 0;

  while (i < highlighted.length) {
    const ch = highlighted[i];
    if (ch === '\n') {
      const closing = '</span>'.repeat(openSpanStack.length);
      lines.push(currentLine + closing);
      currentLine = openSpanStack.join('');
      i++;
      continue;
    }

    if (ch === '<') {
      const closeIdx = highlighted.indexOf('>', i);
      if (closeIdx !== -1) {
        const tag = highlighted.slice(i, closeIdx + 1);
        if (tag.startsWith('</span')) {
          if (openSpanStack.length > 0) {
            openSpanStack.pop();
          }
        } else if (tag.startsWith('<span') && !tag.endsWith('/>')) {
          openSpanStack.push(tag);
        }
        currentLine += tag;
        i = closeIdx + 1;
        continue;
      }
    }

    currentLine += ch;
    i++;
  }

  lines.push(currentLine + '</span>'.repeat(openSpanStack.length));
  return lines;
}

class PlayerApp {
  private readonly root: HTMLElement;
  private recording?: RecordingDocument;
  private diffFrames?: DiffFramesDocument;
  private replayer?: RecordingReplayer;
  private audioSrc?: string;
  private audioEl?: HTMLAudioElement;

  private mode: 'live' | 'diff' = 'live';
  private diffRenderMode: 'lines' | 'unified' = 'lines';
  private autoScroll = true;
  private selectedFileIdOverride: string | null = null;
  private selectedFrameIndex = 0;

  private currentTimeMs = 0;
  private isPlaying = false;
  private playbackRate = 1;
  private isMuted = false;
  private rafId: number | null = null;
  private lastRafTimestamp = 0;

  private cachedHighlightKey = '';
  private cachedHighlightLines: string[] = [];
  private cachedDiffHighlightKey = '';
  private cachedDiffLines: string[] = [];

  private scrubberEl?: HTMLInputElement;
  private timeDisplayEl?: HTMLElement;
  private playBtnEl?: HTMLButtonElement;
  private muteBtnEl?: HTMLButtonElement;
  private markerBannerEl?: HTMLElement;
  private liveViewEl?: HTMLElement;
  private diffViewEl?: HTMLElement;
  private fileTabsEl?: HTMLElement;
  private codeScrollEl?: HTMLElement;
  private frameListEl?: HTMLElement;
  private diffDetailEl?: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;
    window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
      const msg = event.data;
      if (msg?.type === 'load') {
        this.load(msg.recording, msg.diffFrames, msg.audioSrc);
      } else if (msg?.type === 'diffFramesUpdated') {
        this.diffFrames = msg.diffFrames;
        this.cachedDiffHighlightKey = '';
        this.renderViewModeContent();
      }
    });

    window.addEventListener('keydown', (event: KeyboardEvent) => {
      if (!this.recording) {
        return;
      }
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button') {
        return;
      }
      if (event.code === 'Space') {
        event.preventDefault();
        this.togglePlay();
      } else if (event.code === 'ArrowLeft') {
        event.preventDefault();
        this.jumpRelativeFrame(-1);
      } else if (event.code === 'ArrowRight') {
        event.preventDefault();
        this.jumpRelativeFrame(1);
      }
    });

    vscodeApi.postMessage({ type: 'ready' });
  }

  private load(
    recording: RecordingDocument,
    diffFrames: DiffFramesDocument,
    audioSrc?: string
  ): void {
    this.pause();
    this.recording = recording;
    this.diffFrames = diffFrames;
    this.replayer = new RecordingReplayer(recording);
    this.audioSrc = audioSrc;
    this.currentTimeMs = 0;
    this.selectedFileIdOverride = null;
    this.selectedFrameIndex = 0;
    this.cachedHighlightKey = '';
    this.cachedDiffHighlightKey = '';

    this.buildShell();
    this.renderAtTime(0);
  }

  private buildShell(): void {
    if (!this.recording || !this.diffFrames) {
      return;
    }

    const rec = this.recording;
    const verifiedBadge = rec.stats.verifiedReplay
      ? '<span class="sf-badge sf-badge-ok">✓ Replay Verified</span>'
      : '<span class="sf-badge sf-badge-warn">⚠ Replay Mismatch</span>';

    const audioBadge = rec.audio
      ? `<span class="sf-badge">${escapeHtml(rec.audio.format.toUpperCase())} · ${Math.round(rec.audio.sampleRate / 1000)}kHz</span>`
      : '<span class="sf-badge">Code Only</span>';

    const markerTicksHtml = rec.markers
      .map(
        (m, idx) =>
          `<button class="sf-marker-dot" data-marker-index="${idx}" title="${escapeHtml(m.label)} (${formatTimeMs(m.t)})"></button>`
      )
      .join('');

    this.root.innerHTML = `
      <header class="sf-header">
        <div class="sf-header-left">
          <span class="sf-title">${escapeHtml(rec.title)}</span>
          <span class="sf-badge">${rec.stats.fileCount} ${rec.stats.fileCount === 1 ? 'file' : 'files'}</span>
          <span class="sf-badge">${this.diffFrames.frames.length} frames</span>
          ${audioBadge}
          ${verifiedBadge}
        </div>
        <div class="sf-actions">
          <button id="sf-btn-export" class="sf-btn">Export frames.json</button>
          <button id="sf-btn-json" class="sf-btn sf-btn-secondary">Open JSON</button>
          <button id="sf-btn-reveal" class="sf-btn sf-btn-secondary">Reveal</button>
        </div>
      </header>

      <div class="sf-toolbar">
        <div class="sf-mode-tabs">
          <button id="sf-tab-live" class="sf-btn ${this.mode === 'live' ? '' : 'sf-btn-secondary'}">Live Replay</button>
          <button id="sf-tab-diff" class="sf-btn ${this.mode === 'diff' ? '' : 'sf-btn-secondary'}">Diff Frames (hljs)</button>
        </div>
        <div class="sf-toolbar-right">
          <div id="sf-marker-banner" class="sf-marker-banner" hidden></div>
          <label class="sf-checkbox-label">
            <input id="sf-autoscroll" type="checkbox" ${this.autoScroll ? 'checked' : ''} />
            <span>Auto-scroll viewport</span>
          </label>
        </div>
      </div>

      <main class="sf-main">
        <section id="sf-live-view" class="sf-live-container">
          <div id="sf-file-tabs" class="sf-file-tabs"></div>
          <div id="sf-code-scroll" class="sf-code-scroll"></div>
        </section>
        <section id="sf-diff-view" class="sf-diff-layout" hidden>
          <aside id="sf-frame-list" class="sf-frame-list"></aside>
          <div id="sf-diff-detail" class="sf-diff-detail"></div>
        </section>
      </main>

      <footer class="sf-transport">
        <div class="sf-scrubber-wrap">
          <input id="sf-scrubber" class="sf-scrubber" type="range" min="0" max="${Math.max(1, rec.durationMs)}" value="0" step="20" />
        </div>
        ${rec.markers.length > 0 ? `<div id="sf-markers-track" class="sf-markers-track">${markerTicksHtml}</div>` : ''}
        <div class="sf-controls-row">
          <div class="sf-controls-left">
            <button id="sf-btn-prev-frame" class="sf-btn sf-btn-secondary" title="Previous Diff Frame">⏮ Frame</button>
            <button id="sf-btn-play" class="sf-btn">▶ Play</button>
            <button id="sf-btn-next-frame" class="sf-btn sf-btn-secondary" title="Next Diff Frame">Frame ⏭</button>
            <span id="sf-time-display" class="sf-time-display">00:00.0 / ${formatTimeMs(rec.durationMs)}</span>
          </div>
          <div class="sf-controls-right">
            <label for="sf-speed">Speed</label>
            <select id="sf-speed" class="sf-select">
              <option value="0.75">0.75x</option>
              <option value="1" selected>1.0x</option>
              <option value="1.25">1.25x</option>
              <option value="1.5">1.5x</option>
              <option value="2">2.0x</option>
            </select>
            ${this.audioSrc ? '<button id="sf-btn-mute" class="sf-btn sf-btn-secondary">🔊 Mute</button>' : ''}
          </div>
        </div>
      </footer>
    `;

    this.scrubberEl = this.root.querySelector('#sf-scrubber') as HTMLInputElement;
    this.timeDisplayEl = this.root.querySelector('#sf-time-display') as HTMLElement;
    this.playBtnEl = this.root.querySelector('#sf-btn-play') as HTMLButtonElement;
    this.muteBtnEl = this.root.querySelector('#sf-btn-mute') as HTMLButtonElement | undefined;
    this.markerBannerEl = this.root.querySelector('#sf-marker-banner') as HTMLElement;
    this.liveViewEl = this.root.querySelector('#sf-live-view') as HTMLElement;
    this.diffViewEl = this.root.querySelector('#sf-diff-view') as HTMLElement;
    this.fileTabsEl = this.root.querySelector('#sf-file-tabs') as HTMLElement;
    this.codeScrollEl = this.root.querySelector('#sf-code-scroll') as HTMLElement;
    this.frameListEl = this.root.querySelector('#sf-frame-list') as HTMLElement;
    this.diffDetailEl = this.root.querySelector('#sf-diff-detail') as HTMLElement;

    // Position marker dots via CSSOM (no inline style attributes needed for strict CSP)
    const markerButtons = this.root.querySelectorAll<HTMLButtonElement>('.sf-marker-dot');
    markerButtons.forEach((btn) => {
      const idx = Number(btn.dataset.markerIndex);
      const marker = rec.markers[idx];
      if (marker) {
        const pct = rec.durationMs > 0 ? (marker.t / rec.durationMs) * 100 : 0;
        btn.style.left = `${Math.min(100, Math.max(0, pct))}%`;
        btn.addEventListener('click', () => {
          this.seekTo(marker.t);
        });
      }
    });

    if (this.audioSrc) {
      this.audioEl = document.createElement('audio');
      this.audioEl.src = this.audioSrc;
      this.audioEl.preload = 'auto';
      this.audioEl.playbackRate = this.playbackRate;
      this.audioEl.muted = this.isMuted;
      this.audioEl.addEventListener('ended', () => {
        if (!this.recording) {
          return;
        }
        const offset = this.recording.audio?.startOffsetMs ?? 0;
        const audioEndTimeline = offset + (this.audioEl?.duration ?? 0) * 1000;
        if (audioEndTimeline >= this.recording.durationMs - 50) {
          this.pause();
          this.seekTo(this.recording.durationMs);
        }
      });
    } else {
      this.audioEl = undefined;
    }

    this.root.querySelector('#sf-btn-export')?.addEventListener('click', () => {
      vscodeApi.postMessage({ type: 'exportDiffFrames' });
    });
    this.root.querySelector('#sf-btn-json')?.addEventListener('click', () => {
      vscodeApi.postMessage({ type: 'openRecordingJson' });
    });
    this.root.querySelector('#sf-btn-reveal')?.addEventListener('click', () => {
      vscodeApi.postMessage({ type: 'revealInFolder' });
    });

    const liveTab = this.root.querySelector('#sf-tab-live') as HTMLButtonElement;
    const diffTab = this.root.querySelector('#sf-tab-diff') as HTMLButtonElement;
    liveTab.addEventListener('click', () => {
      this.mode = 'live';
      liveTab.classList.remove('sf-btn-secondary');
      diffTab.classList.add('sf-btn-secondary');
      if (this.liveViewEl && this.diffViewEl) {
        this.liveViewEl.hidden = false;
        this.diffViewEl.hidden = true;
      }
      this.renderViewModeContent();
    });
    diffTab.addEventListener('click', () => {
      this.mode = 'diff';
      diffTab.classList.remove('sf-btn-secondary');
      liveTab.classList.add('sf-btn-secondary');
      if (this.liveViewEl && this.diffViewEl) {
        this.liveViewEl.hidden = true;
        this.diffViewEl.hidden = false;
      }
      this.syncSelectedFrameFromTime();
      this.renderViewModeContent();
    });

    const autoScrollInput = this.root.querySelector('#sf-autoscroll') as HTMLInputElement;
    autoScrollInput.addEventListener('change', () => {
      this.autoScroll = autoScrollInput.checked;
    });

    this.playBtnEl.addEventListener('click', () => this.togglePlay());
    this.root.querySelector('#sf-btn-prev-frame')?.addEventListener('click', () => {
      this.jumpRelativeFrame(-1);
    });
    this.root.querySelector('#sf-btn-next-frame')?.addEventListener('click', () => {
      this.jumpRelativeFrame(1);
    });

    this.scrubberEl.addEventListener('input', () => {
      if (!this.scrubberEl) {
        return;
      }
      this.selectedFileIdOverride = null;
      this.seekTo(Number(this.scrubberEl.value));
    });

    const speedSelect = this.root.querySelector('#sf-speed') as HTMLSelectElement;
    speedSelect.addEventListener('change', () => {
      this.playbackRate = Number(speedSelect.value) || 1;
      if (this.audioEl) {
        this.audioEl.playbackRate = this.playbackRate;
      }
    });

    this.muteBtnEl?.addEventListener('click', () => {
      this.isMuted = !this.isMuted;
      if (this.audioEl) {
        this.audioEl.muted = this.isMuted;
      }
      if (this.muteBtnEl) {
        this.muteBtnEl.textContent = this.isMuted ? '🔇 Unmute' : '🔊 Mute';
      }
    });
  }

  private togglePlay(): void {
    if (this.isPlaying) {
      this.pause();
    } else {
      this.play();
    }
  }

  private play(): void {
    if (!this.recording || this.isPlaying) {
      return;
    }
    if (this.currentTimeMs >= this.recording.durationMs) {
      this.currentTimeMs = 0;
    }
    this.isPlaying = true;
    this.selectedFileIdOverride = null;
    if (this.playBtnEl) {
      this.playBtnEl.textContent = '⏸ Pause';
    }

    this.syncAudioElementPlayback(true);
    this.lastRafTimestamp = performance.now();
    this.rafId = requestAnimationFrame((ts) => this.tick(ts));
  }

  private pause(): void {
    this.isPlaying = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.audioEl && !this.audioEl.paused) {
      this.audioEl.pause();
    }
    if (this.playBtnEl) {
      this.playBtnEl.textContent = '▶ Play';
    }
  }

  private seekTo(timeMs: number): void {
    if (!this.recording) {
      return;
    }
    this.currentTimeMs = Math.max(0, Math.min(timeMs, this.recording.durationMs));
    this.syncAudioElementPlayback(this.isPlaying);
    this.syncSelectedFrameFromTime();
    this.renderAtTime(this.currentTimeMs);
  }

  private jumpRelativeFrame(delta: number): void {
    if (!this.diffFrames || this.diffFrames.frames.length === 0) {
      return;
    }
    this.syncSelectedFrameFromTime();
    const nextIdx = Math.max(
      0,
      Math.min(this.diffFrames.frames.length - 1, this.selectedFrameIndex + delta)
    );
    this.selectedFrameIndex = nextIdx;
    this.seekTo(this.diffFrames.frames[nextIdx].t);
  }

  private syncSelectedFrameFromTime(): void {
    if (!this.diffFrames || this.diffFrames.frames.length === 0) {
      this.selectedFrameIndex = 0;
      return;
    }
    const frames = this.diffFrames.frames;
    let idx = 0;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].t <= this.currentTimeMs) {
        idx = i;
      } else {
        break;
      }
    }
    this.selectedFrameIndex = idx;
  }

  private syncAudioElementPlayback(shouldPlay: boolean): void {
    if (!this.audioEl || !this.recording) {
      return;
    }
    const startOffsetMs = this.recording.audio?.startOffsetMs ?? 0;
    const audioSec = Math.max(0, (this.currentTimeMs - startOffsetMs) / 1000);
    const hasAudioRemaining =
      !Number.isFinite(this.audioEl.duration) || audioSec < this.audioEl.duration - 0.02;

    if (this.currentTimeMs >= startOffsetMs && hasAudioRemaining) {
      if (Math.abs(this.audioEl.currentTime - audioSec) > 0.08) {
        this.audioEl.currentTime = audioSec;
      }
      if (shouldPlay && this.audioEl.paused) {
        void this.audioEl.play().catch(() => {});
      } else if (!shouldPlay && !this.audioEl.paused) {
        this.audioEl.pause();
      }
    } else if (!this.audioEl.paused) {
      this.audioEl.pause();
    }
  }

  private tick(now: number): void {
    if (!this.isPlaying || !this.recording) {
      return;
    }

    const dt = now - this.lastRafTimestamp;
    this.lastRafTimestamp = now;

    const startOffsetMs = this.recording.audio?.startOffsetMs ?? 0;
    const usingAudioClock =
      this.audioEl &&
      !this.audioEl.paused &&
      !this.audioEl.ended &&
      this.currentTimeMs >= startOffsetMs;

    if (usingAudioClock && this.audioEl) {
      this.currentTimeMs = Math.min(
        this.recording.durationMs,
        this.audioEl.currentTime * 1000 + startOffsetMs
      );
    } else {
      this.currentTimeMs = Math.min(
        this.recording.durationMs,
        this.currentTimeMs + dt * this.playbackRate
      );
      if (this.audioEl && this.currentTimeMs >= startOffsetMs) {
        this.syncAudioElementPlayback(true);
      }
    }

    this.syncSelectedFrameFromTime();
    this.renderAtTime(this.currentTimeMs);

    if (this.currentTimeMs >= this.recording.durationMs) {
      this.pause();
      return;
    }

    this.rafId = requestAnimationFrame((ts) => this.tick(ts));
  }

  private renderAtTime(timeMs: number): void {
    if (!this.recording) {
      return;
    }
    if (this.scrubberEl) {
      this.scrubberEl.value = String(Math.round(timeMs));
    }
    if (this.timeDisplayEl) {
      this.timeDisplayEl.textContent = `${formatTimeMs(timeMs)} / ${formatTimeMs(this.recording.durationMs)}`;
    }
    this.renderViewModeContent();
  }

  private renderViewModeContent(): void {
    if (!this.recording || !this.replayer) {
      return;
    }

    const state = this.replayer.getStateAt(this.currentTimeMs);
    if (this.markerBannerEl) {
      if (state.lastMarker) {
        this.markerBannerEl.hidden = false;
        this.markerBannerEl.textContent = `⚑ ${state.lastMarker.label} (${formatTimeMs(state.lastMarker.t)})`;
      } else {
        this.markerBannerEl.hidden = true;
      }
    }

    if (this.mode === 'live') {
      this.renderLiveState(state);
    } else {
      this.renderDiffView();
    }
  }

  private renderLiveState(state: ReturnType<RecordingReplayer['getStateAt']>): void {
    if (!this.fileTabsEl || !this.codeScrollEl) {
      return;
    }

    const openFiles = Object.values(state.files).filter((f) => f.isOpen);
    const displayFileId =
      (this.selectedFileIdOverride && state.files[this.selectedFileIdOverride]?.isOpen
        ? this.selectedFileIdOverride
        : state.activeFileId) ?? openFiles[0]?.fileId ?? null;

    this.fileTabsEl.innerHTML = openFiles
      .map((f) => {
        const activeClass = f.fileId === displayFileId ? 'is-active' : '';
        return `<button class="sf-file-tab ${activeClass}" data-file-id="${escapeHtml(f.fileId)}">${escapeHtml(f.path)}</button>`;
      })
      .join('');

    this.fileTabsEl.querySelectorAll<HTMLButtonElement>('.sf-file-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.selectedFileIdOverride = btn.dataset.fileId ?? null;
        this.renderViewModeContent();
      });
    });

    if (!displayFileId || !state.files[displayFileId]) {
      this.codeScrollEl.innerHTML = '<div class="sf-loading">No open file at this timestamp.</div>';
      return;
    }

    const file = state.files[displayFileId];
    const cacheKey = `${file.fileId}:${file.hljsLanguage}:${file.content}`;
    if (this.cachedHighlightKey !== cacheKey) {
      this.cachedHighlightKey = cacheKey;
      this.cachedHighlightLines = highlightLinesHtml(file.content, file.hljsLanguage);
    }

    const activeLines = new Set<number>();
    const cursorLineCol = new Map<number, number>();
    for (const sel of file.selections) {
      activeLines.add(sel.active.line);
      if (!cursorLineCol.has(sel.active.line)) {
        cursorLineCol.set(sel.active.line, sel.active.character);
      }
    }

    const viewportLines = new Set<number>();
    for (const vr of file.visibleRanges) {
      for (let line = vr.startLine; line <= vr.endLine; line++) {
        viewportLines.add(line);
      }
    }

    const rowsHtml = this.cachedHighlightLines
      .map((lineHtml, idx) => {
        const classes = ['sf-code-row'];
        if (activeLines.has(idx)) {
          classes.push('is-active-line');
        }
        if (viewportLines.has(idx)) {
          classes.push('is-viewport-line');
        }
        const col = cursorLineCol.get(idx);
        const cursorBadge =
          col !== undefined ? `<span class="sf-cursor-pill">Ln ${idx + 1}, Col ${col + 1}</span>` : '';
        return `<tr class="${classes.join(' ')}" data-line="${idx}"><td class="sf-gutter">${idx + 1}</td><td class="sf-code-cell">${lineHtml || '&nbsp;'}${cursorBadge}</td></tr>`;
      })
      .join('');

    this.codeScrollEl.innerHTML = `<table class="sf-code-table"><tbody>${rowsHtml}</tbody></table>`;

    if (this.autoScroll && file.visibleRanges.length > 0) {
      const targetLine = file.visibleRanges[0].startLine;
      const targetRow = this.codeScrollEl.querySelector<HTMLElement>(
        `tr[data-line="${targetLine}"]`
      );
      if (targetRow) {
        targetRow.scrollIntoView({ block: 'start' });
      }
    }
  }

  private renderDiffView(): void {
    if (!this.diffFrames || !this.frameListEl || !this.diffDetailEl) {
      return;
    }

    const frames = this.diffFrames.frames;
    if (frames.length === 0) {
      this.frameListEl.innerHTML = '';
      this.diffDetailEl.innerHTML = '<div class="sf-loading">No diff frames generated.</div>';
      return;
    }

    this.selectedFrameIndex = Math.max(0, Math.min(this.selectedFrameIndex, frames.length - 1));

    this.frameListEl.innerHTML = frames
      .map((frame, idx) => {
        const selectedClass = idx === this.selectedFrameIndex ? 'is-selected' : '';
        const addCount =
          frame.changedLineNumbers.added.length + frame.changedLineNumbers.modified.length;
        const label = frame.markerLabel ? `${frame.reason}: ${frame.markerLabel}` : frame.reason;
        return `
          <button class="sf-frame-item ${selectedClass}" data-frame-idx="${idx}">
            <div class="sf-frame-item-top">
              <span>#${frame.index} ${escapeHtml(label)}</span>
              <span>${formatTimeMs(frame.t)}</span>
            </div>
            <div class="sf-frame-item-sub">
              <span>${escapeHtml(frame.path)}</span>
              <span>+${addCount} / -${frame.removedLineCount}</span>
            </div>
          </button>
        `;
      })
      .join('');

    this.frameListEl.querySelectorAll<HTMLButtonElement>('.sf-frame-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.frameIdx);
        if (Number.isFinite(idx) && frames[idx]) {
          this.selectedFrameIndex = idx;
          this.seekTo(frames[idx].t);
        }
      });
    });

    const frame = frames[this.selectedFrameIndex];
    this.renderDiffFrameDetail(frame);
  }

  private renderDiffFrameDetail(frame: DiffFrame): void {
    if (!this.diffDetailEl) {
      return;
    }

    let bodyHtml = '';
    if (this.diffRenderMode === 'unified') {
      const patchText = frame.unifiedDiff || '(No changes in this frame)';
      const patchLines = highlightLinesHtml(patchText, 'diff');
      bodyHtml = `<table class="sf-code-table"><tbody>${patchLines
        .map(
          (lineHtml, idx) =>
            `<tr class="sf-code-row"><td class="sf-gutter">${idx + 1}</td><td class="sf-code-cell">${lineHtml || '&nbsp;'}</td></tr>`
        )
        .join('')}</tbody></table>`;
    } else {
      const cacheKey = `${frame.index}:${frame.hljsLanguage}:${frame.content}:${frame.previousContent}`;
      if (this.cachedDiffHighlightKey !== cacheKey) {
        this.cachedDiffHighlightKey = cacheKey;
        const currHighlighted = highlightLinesHtml(frame.content, frame.hljsLanguage);
        const prevHighlighted = highlightLinesHtml(frame.previousContent, frame.hljsLanguage);
        const modifiedSet = new Set(frame.changedLineNumbers.modified);

        this.cachedDiffLines = frame.lines.map((line) => {
          let rowClass = 'sf-code-row';
          let sign = ' ';
          let lineNo = '';
          let codeHtml = escapeHtml(line.text);

          if (line.type === 'added') {
            const isMod = line.newLineNumber !== null && modifiedSet.has(line.newLineNumber);
            rowClass += isMod ? ' is-modified' : ' is-added';
            sign = '+';
            lineNo = String(line.newLineNumber ?? '');
            if (line.newLineNumber !== null && currHighlighted[line.newLineNumber - 1] !== undefined) {
              codeHtml = currHighlighted[line.newLineNumber - 1];
            }
          } else if (line.type === 'removed') {
            rowClass += ' is-removed';
            sign = '-';
            lineNo = String(line.oldLineNumber ?? '');
            if (line.oldLineNumber !== null && prevHighlighted[line.oldLineNumber - 1] !== undefined) {
              codeHtml = prevHighlighted[line.oldLineNumber - 1];
            }
          } else {
            lineNo = String(line.newLineNumber ?? line.oldLineNumber ?? '');
            if (line.newLineNumber !== null && currHighlighted[line.newLineNumber - 1] !== undefined) {
              codeHtml = currHighlighted[line.newLineNumber - 1];
            }
          }

          return `<tr class="${rowClass}"><td class="sf-gutter">${lineNo}</td><td class="sf-gutter-sign">${sign}</td><td class="sf-code-cell">${codeHtml || '&nbsp;'}</td></tr>`;
        });
      }

      bodyHtml = `<table class="sf-code-table"><tbody>${this.cachedDiffLines.join('')}</tbody></table>`;
    }

    this.diffDetailEl.innerHTML = `
      <div class="sf-diff-subheader">
        <span><strong>${escapeHtml(frame.path)}</strong> · ${escapeHtml(frame.hljsLanguage)} · ${formatTimeMs(frame.t)} → ${formatTimeMs(frame.endT)}</span>
        <div class="sf-mode-tabs">
          <button id="sf-diff-lines-btn" class="sf-btn ${this.diffRenderMode === 'lines' ? '' : 'sf-btn-secondary'}">Highlighted Lines</button>
          <button id="sf-diff-unified-btn" class="sf-btn ${this.diffRenderMode === 'unified' ? '' : 'sf-btn-secondary'}">Unified Diff</button>
        </div>
      </div>
      <div class="sf-code-scroll">${bodyHtml}</div>
    `;

    this.diffDetailEl.querySelector('#sf-diff-lines-btn')?.addEventListener('click', () => {
      this.diffRenderMode = 'lines';
      this.renderDiffFrameDetail(frame);
    });
    this.diffDetailEl.querySelector('#sf-diff-unified-btn')?.addEventListener('click', () => {
      this.diffRenderMode = 'unified';
      this.renderDiffFrameDetail(frame);
    });
  }
}

const appRoot = document.getElementById('app');
if (appRoot) {
  new PlayerApp(appRoot);
}
