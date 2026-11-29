import { highlightLinesHtml } from '../../core/highlight';
import type { ReplayState } from '../../core/types';
import { escapeHtml } from './utils';

export class LiveView {
  private readonly fileTabsEl: HTMLElement;
  private readonly codeScrollEl: HTMLElement;
  private readonly onSelectFile: (fileId: string | null) => void;

  private cachedHighlightKey = '';
  private cachedHighlightLines: string[] = [];
  private lastTabsKey = '';
  private lastBodyKey = '';
  private lastAutoScrollKey = '';

  constructor(
    fileTabsEl: HTMLElement,
    codeScrollEl: HTMLElement,
    onSelectFile: (fileId: string | null) => void
  ) {
    this.fileTabsEl = fileTabsEl;
    this.codeScrollEl = codeScrollEl;
    this.onSelectFile = onSelectFile;
  }

  resetAutoScroll(): void {
    this.lastAutoScrollKey = '';
  }

  render(state: ReplayState, selectedFileIdOverride: string | null, autoScroll: boolean): void {
    const openFiles = Object.values(state.files).filter((f) => f.isOpen);
    const displayFileId =
      (selectedFileIdOverride && state.files[selectedFileIdOverride]?.isOpen
        ? selectedFileIdOverride
        : state.activeFileId) ?? openFiles[0]?.fileId ?? null;

    const tabsKey = openFiles
      .map((f) => `${f.fileId}:${f.path}:${f.fileId === displayFileId ? 1 : 0}`)
      .join('|');
    if (tabsKey !== this.lastTabsKey) {
      this.lastTabsKey = tabsKey;
      this.fileTabsEl.innerHTML = openFiles
        .map((f) => {
          const activeClass = f.fileId === displayFileId ? 'is-active' : '';
          return `<button class="sf-file-tab ${activeClass}" data-file-id="${escapeHtml(f.fileId)}">${escapeHtml(f.path)}</button>`;
        })
        .join('');

      this.fileTabsEl.querySelectorAll<HTMLButtonElement>('.sf-file-tab').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.onSelectFile(btn.dataset.fileId ?? null);
        });
      });
    }

    if (!displayFileId || !state.files[displayFileId]) {
      if (this.lastBodyKey !== '__EMPTY__') {
        this.lastBodyKey = '__EMPTY__';
        this.lastAutoScrollKey = '';
        this.codeScrollEl.innerHTML = '<div class="sf-loading">No open file at this timestamp.</div>';
      }
      return;
    }

    const file = state.files[displayFileId];
    const selectionsKey = file.selections
      .map((s) => `${s.active.line}:${s.active.character}`)
      .join(',');
    const viewportKey = file.visibleRanges
      .map((vr) => `${vr.startLine}-${vr.endLine}`)
      .join(',');
    const cacheKey = `${file.fileId}:${file.hljsLanguage}:${file.content}`;
    const bodyKey = `${cacheKey}|${selectionsKey}|${viewportKey}`;

    if (bodyKey !== this.lastBodyKey) {
      this.lastBodyKey = bodyKey;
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
    }

    if (autoScroll && file.visibleRanges.length > 0) {
      const targetLine = file.visibleRanges[0].startLine;
      const scrollKey = `${displayFileId}:${targetLine}`;
      if (scrollKey !== this.lastAutoScrollKey) {
        this.lastAutoScrollKey = scrollKey;
        const targetRow = this.codeScrollEl.querySelector<HTMLElement>(
          `tr[data-line="${targetLine}"]`
        );
        if (targetRow) {
          targetRow.scrollIntoView({ block: 'start' });
        }
      }
    }
  }
}
