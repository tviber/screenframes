import hljs from 'highlight.js/lib/common';

export function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Highlights a full source string with highlight.js and splits it into per-line HTML
 * while balancing open <span> tags across line breaks (needed for multi-line comments/strings).
 */
export function highlightLinesHtml(code: string, hljsLanguage: string): string[] {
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
