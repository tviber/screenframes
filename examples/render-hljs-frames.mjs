#!/usr/bin/env node
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createTwoFilesPatch, diffLines } from 'diff';
import hljs from 'highlight.js';

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatTimeMs(ms) {
  const clamped = Math.max(0, ms);
  const totalSec = Math.floor(clamped / 1000);
  const tenths = Math.floor((clamped % 1000) / 100);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${tenths}`;
}

function highlightLinesHtml(code, language) {
  let highlighted;
  if (language && language !== 'plaintext' && hljs.getLanguage(language)) {
    highlighted = hljs.highlight(code, { language, ignoreIllegals: true }).value;
  } else {
    highlighted = escapeHtml(code);
  }

  const lines = [];
  const openSpans = [];
  let current = '';

  for (let i = 0; i < highlighted.length; i++) {
    const ch = highlighted[i];
    if (ch === '\n') {
      lines.push(current + '</span>'.repeat(openSpans.length));
      current = openSpans.join('');
      continue;
    }
    if (ch === '<') {
      const closeIdx = highlighted.indexOf('>', i);
      if (closeIdx !== -1) {
        const tag = highlighted.slice(i, closeIdx + 1);
        if (tag.startsWith('</span')) {
          if (openSpans.length > 0) openSpans.pop();
        } else if (tag.startsWith('<span') && !tag.endsWith('/>')) {
          openSpans.push(tag);
        }
        current += tag;
        i = closeIdx;
        continue;
      }
    }
    current += ch;
  }

  lines.push(current + '</span>'.repeat(openSpans.length));
  return lines;
}

function splitChangeLines(value) {
  const normalized = value.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function applyTextChanges(content, changes) {
  let next = content;
  for (const c of changes) {
    next = next.slice(0, c.rangeOffset) + c.text + next.slice(c.rangeOffset + c.rangeLength);
  }
  return next;
}

function fallbackBuildDiffFrames(recording, idleGapMs = 800) {
  const contents = {};
  const lastEmitted = {};
  for (const [id, file] of Object.entries(recording.files)) {
    contents[id] = file.initialContent;
    lastEmitted[id] = file.initialContent;
  }

  const frames = [];
  let activeFileId = recording.initialActiveFileId;
  let pending = null;

  const emitFrame = (t, reason, fileId, markerLabel) => {
    const recFile = recording.files[fileId];
    if (!recFile) return;
    const content = contents[fileId] ?? '';
    const previousContent = reason === 'initial' ? content : (lastEmitted[fileId] ?? '');
    lastEmitted[fileId] = content;

    const lines = [];
    const added = [];
    const modified = [];
    let removedLineCount = 0;

    if (reason === 'initial') {
      const rawLines = splitChangeLines(content.endsWith('\n') ? content : `${content}\n`);
      for (let i = 0; i < rawLines.length; i++) {
        lines.push({
          type: 'context',
          oldLineNumber: i + 1,
          newLineNumber: i + 1,
          text: rawLines[i]
        });
      }
    } else {
      let oldLine = 1;
      let newLine = 1;
      let sawRemoved = false;
      for (const part of diffLines(previousContent, content)) {
        const partLines = splitChangeLines(part.value);
        if (part.removed) {
          for (const text of partLines) {
            lines.push({ type: 'removed', oldLineNumber: oldLine++, newLineNumber: null, text });
            removedLineCount++;
          }
          sawRemoved = true;
        } else if (part.added) {
          for (const text of partLines) {
            lines.push({ type: 'added', oldLineNumber: null, newLineNumber: newLine, text });
            if (sawRemoved) modified.push(newLine);
            else added.push(newLine);
            newLine++;
          }
          sawRemoved = false;
        } else {
          for (const text of partLines) {
            lines.push({ type: 'context', oldLineNumber: oldLine++, newLineNumber: newLine++, text });
          }
          sawRemoved = false;
        }
      }
    }

    frames.push({
      index: frames.length,
      t,
      endT: t,
      durationMs: 0,
      reason,
      ...(markerLabel ? { markerLabel } : {}),
      fileId,
      path: recFile.path,
      languageId: recFile.languageId,
      hljsLanguage: recFile.hljsLanguage,
      content,
      previousContent,
      unifiedDiff:
        reason === 'initial' || previousContent === content
          ? ''
          : createTwoFilesPatch(recFile.path, recFile.path, previousContent, content),
      lines,
      changedLineNumbers: { added, modified },
      removedLineCount,
      selections: [],
      visibleRanges: []
    });
  };

  const flushPending = () => {
    if (!pending) return;
    const p = pending;
    pending = null;
    emitFrame(p.lastEditT, 'edit', p.fileId);
  };

  if (activeFileId && recording.files[activeFileId]) {
    emitFrame(0, 'initial', activeFileId);
  }

  for (const event of recording.events) {
    if (event.type === 'doc.change') {
      if (pending && (pending.fileId !== event.fileId || event.t - pending.lastEditT >= idleGapMs)) {
        flushPending();
      }
      contents[event.fileId] = applyTextChanges(contents[event.fileId] ?? '', event.changes);
      pending = { fileId: event.fileId, lastEditT: event.t };
    } else if (event.type === 'editor.active') {
      if (event.fileId !== activeFileId) {
        flushPending();
        activeFileId = event.fileId;
        if (event.fileId) emitFrame(event.t, 'file-switch', event.fileId);
      }
    } else if (event.type === 'doc.save') {
      if (pending && (pending.fileId !== event.fileId || event.t - pending.lastEditT >= idleGapMs)) {
        flushPending();
      }
      if (pending && pending.fileId === event.fileId) pending = null;
      emitFrame(event.t, 'save', event.fileId);
    } else if (event.type === 'marker') {
      const target = event.fileId ?? activeFileId;
      if (pending && (pending.fileId !== target || event.t - pending.lastEditT >= idleGapMs)) {
        flushPending();
      }
      if (pending && pending.fileId === target) pending = null;
      if (target) emitFrame(event.t, 'marker', target, event.label);
    }
  }
  flushPending();

  const totalDuration = Math.max(recording.durationMs, frames.length ? frames[frames.length - 1].t : 0);
  for (let i = 0; i < frames.length; i++) {
    const endT = i < frames.length - 1 ? frames[i + 1].t : totalDuration;
    frames[i].endT = endT;
    frames[i].durationMs = Math.max(0, endT - frames[i].t);
  }

  return {
    schemaVersion: '1.0.0',
    recordingId: recording.id,
    title: recording.title,
    durationMs: totalDuration,
    idleGapMs,
    ...(recording.audio ? { audio: recording.audio } : {}),
    markers: recording.markers ?? [],
    frames
  };
}

function renderFrameCard(frame) {
  const currHtml = highlightLinesHtml(frame.content, frame.hljsLanguage);
  const prevHtml = highlightLinesHtml(frame.previousContent, frame.hljsLanguage);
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
    framesDoc = fallbackBuildDiffFrames(recordingDoc);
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
