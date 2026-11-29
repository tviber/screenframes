import { RecordingReplayer } from '../../core/replayer';
import type { DiffFramesDocument, RecordingDocument } from '../../core/types';
import { DiffView } from './diffView';
import { LiveView } from './liveView';
import { escapeHtml, formatTimeMs } from './utils';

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

class PlayerApp {
  private readonly root: HTMLElement;
  private recording?: RecordingDocument;
  private diffFrames?: DiffFramesDocument;
  private replayer?: RecordingReplayer;
  private audioSrc?: string;
  private audioEl?: HTMLAudioElement;

  private mode: 'live' | 'diff' = 'live';
  private autoScroll = true;
  private selectedFileIdOverride: string | null = null;
  private selectedFrameIndex = 0;

  private currentTimeMs = 0;
  private isPlaying = false;
  private playbackRate = 1;
  private isMuted = false;
  private rafId: number | null = null;
  private lastRafTimestamp = 0;

  private lastTimeDisplayText = '';
  private lastMarkerBannerKey = '';

  private scrubberEl?: HTMLInputElement;
  private timeDisplayEl?: HTMLElement;
  private playBtnEl?: HTMLButtonElement;
  private muteBtnEl?: HTMLButtonElement;
  private markerBannerEl?: HTMLElement;
  private liveViewEl?: HTMLElement;
  private diffViewEl?: HTMLElement;
  private liveView?: LiveView;
  private diffView?: DiffView;

  constructor(root: HTMLElement) {
    this.root = root;
    window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
      const msg = event.data;
      if (msg?.type === 'load') {
        this.load(msg.recording, msg.diffFrames, msg.audioSrc);
      } else if (msg?.type === 'diffFramesUpdated') {
        this.diffFrames = msg.diffFrames;
        this.diffView?.invalidate();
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
    this.lastTimeDisplayText = '';
    this.lastMarkerBannerKey = '';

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

    const fileTabsEl = this.root.querySelector('#sf-file-tabs') as HTMLElement;
    const codeScrollEl = this.root.querySelector('#sf-code-scroll') as HTMLElement;
    const frameListEl = this.root.querySelector('#sf-frame-list') as HTMLElement;
    const diffDetailEl = this.root.querySelector('#sf-diff-detail') as HTMLElement;

    this.liveView = new LiveView(fileTabsEl, codeScrollEl, (fileId) => {
      this.selectedFileIdOverride = fileId;
      this.renderViewModeContent();
    });
    this.diffView = new DiffView(frameListEl, diffDetailEl, (idx, t) => {
      this.selectedFrameIndex = idx;
      this.seekTo(t);
    });

    // Position marker dots via CSSOM to satisfy strict CSP without inline style attributes
    this.root.querySelectorAll<HTMLButtonElement>('.sf-marker-dot').forEach((btn) => {
      const idx = Number(btn.dataset.markerIndex);
      const marker = rec.markers[idx];
      if (marker) {
        const pct = rec.durationMs > 0 ? (marker.t / rec.durationMs) * 100 : 0;
        btn.style.left = `${Math.min(100, Math.max(0, pct))}%`;
        btn.addEventListener('click', () => this.seekTo(marker.t));
      }
    });

    this.initAudio();
    this.bindControls();
  }

  private initAudio(): void {
    if (!this.audioSrc) {
      this.audioEl = undefined;
      return;
    }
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
  }

  private bindControls(): void {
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
      if (this.autoScroll) {
        this.liveView?.resetAutoScroll();
        this.renderViewModeContent();
      }
    });

    this.playBtnEl?.addEventListener('click', () => this.togglePlay());
    this.root.querySelector('#sf-btn-prev-frame')?.addEventListener('click', () => {
      this.jumpRelativeFrame(-1);
    });
    this.root.querySelector('#sf-btn-next-frame')?.addEventListener('click', () => {
      this.jumpRelativeFrame(1);
    });

    this.scrubberEl?.addEventListener('input', () => {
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
      const nextText = `${formatTimeMs(timeMs)} / ${formatTimeMs(this.recording.durationMs)}`;
      if (nextText !== this.lastTimeDisplayText) {
        this.lastTimeDisplayText = nextText;
        this.timeDisplayEl.textContent = nextText;
      }
    }
    this.renderViewModeContent();
  }

  private renderViewModeContent(): void {
    if (!this.recording || !this.replayer) {
      return;
    }

    const state = this.replayer.getStateAt(this.currentTimeMs);
    if (this.markerBannerEl) {
      const nextBannerKey = state.lastMarker
        ? `⚑ ${state.lastMarker.label} (${formatTimeMs(state.lastMarker.t)})`
        : '';
      if (nextBannerKey !== this.lastMarkerBannerKey) {
        this.lastMarkerBannerKey = nextBannerKey;
        if (nextBannerKey) {
          this.markerBannerEl.hidden = false;
          this.markerBannerEl.textContent = nextBannerKey;
        } else {
          this.markerBannerEl.hidden = true;
        }
      }
    }

    if (this.mode === 'live') {
      this.liveView?.render(state, this.selectedFileIdOverride, this.autoScroll);
    } else if (this.diffFrames) {
      this.diffView?.render(this.diffFrames, this.selectedFrameIndex);
    }
  }
}

const appRoot = document.getElementById('app');
if (appRoot) {
  new PlayerApp(appRoot);
}
