#!/usr/bin/env node
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  buildDiffFrames,
  escapeHtml,
  getFramePreviousContent,
  highlightLinesHtml
} from '../dist/core.mjs';

function formatTimeMs(ms) {
  const clamped = Math.max(0, ms);
  const totalSec = Math.floor(clamped / 1000);
  const tenths = Math.floor((clamped % 1000) / 100);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

function renderFrameCard(frame) {
  const currHtml = highlightLinesHtml(frame.content, frame.hljsLanguage);
  const prevHtml = highlightLinesHtml(getFramePreviousContent(frame), frame.hljsLanguage);
  const modifiedSet = new Set(frame.changedLineNumbers.modified);

  const rows = frame.lines
    .map((line) => {
      let cls = 'line-ctx';
      let sign = ' ';
      let lineNum = '';
      let html = escapeHtml(line.text);

      if (line.type === 'added') {
        cls = line.newLineNumber !== null && modifiedSet.has(line.newLineNumber) ? 'line-mod' : 'line-add';
        sign = '+';
        lineNum = String(line.newLineNumber ?? '');
        if (line.newLineNumber !== null && currHtml[line.newLineNumber - 1] !== undefined) {
          html = currHtml[line.newLineNumber - 1];
        }
      } else if (line.type === 'removed') {
        cls = 'line-rem';
        sign = '-';
        lineNum = String(line.oldLineNumber ?? '');
        if (line.oldLineNumber !== null && prevHtml[line.oldLineNumber - 1] !== undefined) {
          html = prevHtml[line.oldLineNumber - 1];
        }
      } else {
        lineNum = String(line.newLineNumber ?? line.oldLineNumber ?? '');
        if (line.newLineNumber !== null && currHtml[line.newLineNumber - 1] !== undefined) {
          html = currHtml[line.newLineNumber - 1];
        }
      }

      return `<tr class="${cls}"><td class="num">${lineNum}</td><td class="sign">${sign}</td><td class="code">${html || '&nbsp;'}</td></tr>`;
    })
    .join('\n');

  const reasonBadge = frame.markerLabel ? `${frame.reason}: ${frame.markerLabel}` : frame.reason;

  return `
    <article class="frame-card" id="frame-${frame.index}" data-t="${frame.t}" data-end-t="${frame.endT}">
      <header class="frame-header">
        <div>
          <strong>#${frame.index}</strong>
          <span class="pill">${escapeHtml(reasonBadge)}</span>
          <span class="path">${escapeHtml(frame.path)}</span>
          <span class="lang">${escapeHtml(frame.hljsLanguage)}</span>
        </div>
        <div class="timing">
          <span>${formatTimeMs(frame.t)} → ${formatTimeMs(frame.endT)} (${frame.durationMs}ms)</span>
          <button type="button" class="jump-btn" onclick="jumpToMs(${frame.t})">Seek Audio</button>
        </div>
      </header>
      <div class="code-wrap">
        <table><tbody>${rows}</tbody></table>
      </div>
    </article>
  `;
}

async function main() {
  const recordingDir = process.argv[2];
  if (!recordingDir) {
    console.error('Usage: node examples/render-hljs-frames.mjs <recording-dir> [output.html]');
    process.exit(1);
  }

  const resolvedDir = path.resolve(recordingDir);
  const outputHtmlPath = path.resolve(process.argv[3] ?? path.join(resolvedDir, 'hljs-storyboard.html'));

  let framesDoc;
  const framesJsonPath = path.join(resolvedDir, 'frames.json');
  try {
    framesDoc = JSON.parse(await fs.readFile(framesJsonPath, 'utf8'));
  } catch {
    const recordingJsonPath = path.join(resolvedDir, 'recording.json');
    const recordingDoc = JSON.parse(await fs.readFile(recordingJsonPath, 'utf8'));
    framesDoc = buildDiffFrames(recordingDoc);
  }

  let audioHtml = '';
  const startOffsetMs = framesDoc.audio?.startOffsetMs ?? 0;
  if (framesDoc.audio?.file) {
    const audioAbs = path.join(resolvedDir, framesDoc.audio.file);
    try {
      await fs.access(audioAbs);
      const relAudio = path.relative(path.dirname(outputHtmlPath), audioAbs).replace(/\\/g, '/');
      audioHtml = `
        <div class="audio-bar">
          <audio id="sf-audio" controls src="${escapeHtml(relAudio)}"></audio>
          <span class="meta">offset: ${startOffsetMs}ms · ${escapeHtml(framesDoc.audio.format.toUpperCase())}</span>
        </div>
      `;
    } catch {
      // No audio file present on disk
    }
  }

  const framesHtml = framesDoc.frames.map(renderFrameCard).join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ScreenFrames hljs Storyboard - ${escapeHtml(framesDoc.title)}</title>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0d1117; color: #e6edf3; }
    .topbar { position: sticky; top: 0; z-index: 10; background: #161b22; border-bottom: 1px solid #30363d; padding: 12px 20px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
    .audio-bar { display: flex; align-items: center; gap: 10px; }
    .meta { color: #8b949e; font-size: 12px; }
    .container { max-width: 1080px; margin: 20px auto; padding: 0 16px 60px; display: flex; flex-direction: column; gap: 18px; }
    .frame-card { border: 1px solid #30363d; border-radius: 8px; overflow: hidden; background: #161b22; }
    .frame-card.is-current { border-color: #58a6ff; box-shadow: 0 0 0 1px #58a6ff; }
    .frame-header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; padding: 10px 14px; background: #1c2128; border-bottom: 1px solid #30363d; font-size: 13px; }
    .pill { background: #30363d; padding: 2px 8px; border-radius: 999px; font-size: 11px; margin: 0 6px; }
    .path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #79c0ff; }
    .lang { color: #8b949e; font-size: 11px; margin-left: 6px; }
    .timing { display: flex; align-items: center; gap: 10px; font-size: 12px; color: #8b949e; }
    .jump-btn { background: #238636; color: #fff; border: none; border-radius: 4px; padding: 4px 8px; cursor: pointer; font-size: 11px; }
    .code-wrap { overflow-x: auto; padding: 8px 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; line-height: 1.5; }
    table { width: 100%; border-collapse: collapse; }
    td.num { width: 48px; text-align: right; padding: 0 10px; color: #6e7681; user-select: none; }
    td.sign { width: 20px; text-align: center; user-select: none; color: #8b949e; }
    td.code { white-space: pre-wrap; word-break: break-word; padding-right: 16px; }
    tr.line-add { background: rgba(46, 160, 67, 0.20); }
    tr.line-add td.sign { color: #3fb950; }
    tr.line-mod { background: rgba(56, 139, 253, 0.18); }
    tr.line-mod td.sign { color: #58a6ff; }
    tr.line-rem { background: rgba(248, 81, 73, 0.20); }
    tr.line-rem td.sign { color: #f85149; }
    .hljs-comment, .hljs-quote { color: #8b949e; font-style: italic; }
    .hljs-keyword, .hljs-selector-tag { color: #ff7b72; }
    .hljs-string, .hljs-attr { color: #a5d6ff; }
    .hljs-number, .hljs-literal, .hljs-variable { color: #79c0ff; }
    .hljs-title, .hljs-section { color: #d2a8ff; }
    .hljs-type, .hljs-built_in { color: #ffa657; }
    .hljs-addition { color: #3fb950; }
    .hljs-deletion { color: #f85149; }
  </style>
</head>
<body>
  <header class="topbar">
    <div>
      <strong>${escapeHtml(framesDoc.title)}</strong>
      <span class="meta"> · ${framesDoc.frames.length} diff frames · ${formatTimeMs(framesDoc.durationMs)}</span>
    </div>
    ${audioHtml}
  </header>
  <main class="container">
    ${framesHtml}
  </main>
  <script>
    const audio = document.getElementById('sf-audio');
    const startOffsetMs = ${startOffsetMs};
    function jumpToMs(tMs) {
      if (!audio) return;
      audio.currentTime = Math.max(0, (tMs - startOffsetMs) / 1000);
      audio.play().catch(() => {});
    }
    if (audio) {
      const cards = Array.from(document.querySelectorAll('.frame-card'));
      audio.addEventListener('timeupdate', () => {
        const tMs = audio.currentTime * 1000 + startOffsetMs;
        for (const card of cards) {
          const start = Number(card.dataset.t);
          const end = Number(card.dataset.endT);
          const active = tMs >= start && tMs <= end;
          card.classList.toggle('is-current', active);
        }
      });
    }
  </script>
</body>
</html>`;

  await fs.writeFile(outputHtmlPath, html, 'utf8');
  console.log(`Generated ${framesDoc.frames.length} hljs frames -> ${outputHtmlPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
