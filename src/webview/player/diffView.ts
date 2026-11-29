import { formatFrameUnifiedDiff, getFramePreviousContent } from '../../core/diffEngine';
import { highlightLinesHtml } from '../../core/highlight';
import type { DiffFrame, DiffFramesDocument } from '../../core/types';
import { escapeHtml, formatTimeMs } from './utils';

export class DiffView {
  private readonly frameListEl: HTMLElement;
  private readonly diffDetailEl: HTMLElement;
  private readonly onSelectFrame: (index: number, timeMs: number) => void;

  private renderMode: 'lines' | 'unified' = 'lines';
  private cachedDiffHighlightKey = '';
  private cachedDiffLines: string[] = [];
  private lastListKey = '';
  private lastDetailKey = '';

  constructor(
    frameListEl: HTMLElement,
    diffDetailEl: HTMLElement,
    onSelectFrame: (index: number, timeMs: number) => void
  ) {
    this.frameListEl = frameListEl;
    this.diffDetailEl = diffDetailEl;
    this.onSelectFrame = onSelectFrame;
  }

  invalidate(): void {
    this.cachedDiffHighlightKey = '';
    this.lastListKey = '';
    this.lastDetailKey = '';
  }

  render(diffFrames: DiffFramesDocument, selectedFrameIndex: number): void {
    const frames = diffFrames.frames;
    if (frames.length === 0) {
      if (this.lastListKey !== '__EMPTY__') {
        this.lastListKey = '__EMPTY__';
        this.lastDetailKey = '__EMPTY__';
        this.frameListEl.innerHTML = '';
        this.diffDetailEl.innerHTML = '<div class="sf-loading">No diff frames generated.</div>';
      }
      return;
    }

    const clampedIdx = Math.max(0, Math.min(selectedFrameIndex, frames.length - 1));
    const listKey = `${diffFrames.recordingId}:${frames.length}:${clampedIdx}`;
    if (listKey !== this.lastListKey) {
      this.lastListKey = listKey;
      this.frameListEl.innerHTML = frames
        .map((frame, idx) => {
          const selectedClass = idx === clampedIdx ? 'is-selected' : '';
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
            this.onSelectFrame(idx, frames[idx].t);
          }
        });
      });
    }

    const frame = frames[clampedIdx];
    const detailKey = `${listKey}:${this.renderMode}`;
    if (detailKey !== this.lastDetailKey) {
      this.lastDetailKey = detailKey;
      this.renderDetail(frame, diffFrames, clampedIdx);
    }
  }

  private renderDetail(
    frame: DiffFrame,
    diffFrames: DiffFramesDocument,
    selectedFrameIndex: number
  ): void {
    let bodyHtml = '';
    if (this.renderMode === 'unified') {
      const patchText = formatFrameUnifiedDiff(frame) || '(No changes in this frame)';
      const patchLines = highlightLinesHtml(patchText, 'diff');
      bodyHtml = `<table class="sf-code-table"><tbody>${patchLines
        .map(
          (lineHtml, idx) =>
            `<tr class="sf-code-row"><td class="sf-gutter">${idx + 1}</td><td class="sf-code-cell">${lineHtml || '&nbsp;'}</td></tr>`
        )
        .join('')}</tbody></table>`;
    } else {
      const cacheKey = `${frame.index}:${frame.hljsLanguage}:${frame.content}:${frame.lines.length}`;
      if (this.cachedDiffHighlightKey !== cacheKey) {
        this.cachedDiffHighlightKey = cacheKey;
        const currHighlighted = highlightLinesHtml(frame.content, frame.hljsLanguage);
        const prevHighlighted = highlightLinesHtml(
          getFramePreviousContent(frame),
          frame.hljsLanguage
        );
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
          <button id="sf-diff-lines-btn" class="sf-btn ${this.renderMode === 'lines' ? '' : 'sf-btn-secondary'}">Highlighted Lines</button>
          <button id="sf-diff-unified-btn" class="sf-btn ${this.renderMode === 'unified' ? '' : 'sf-btn-secondary'}">Unified Diff</button>
        </div>
      </div>
      <div class="sf-code-scroll">${bodyHtml}</div>
    `;

    this.diffDetailEl.querySelector('#sf-diff-lines-btn')?.addEventListener('click', () => {
      this.renderMode = 'lines';
      this.lastDetailKey = '';
      this.render(diffFrames, selectedFrameIndex);
    });
    this.diffDetailEl.querySelector('#sf-diff-unified-btn')?.addEventListener('click', () => {
      this.renderMode = 'unified';
      this.lastDetailKey = '';
      this.render(diffFrames, selectedFrameIndex);
    });
  }
}
