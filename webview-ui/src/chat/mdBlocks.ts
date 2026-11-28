// Chat markdown (S-18): markdown-it with `html: false` (raw HTML in model
// output is escaped, never parsed) and highlight.js for code. Neither uses
// eval, so both run under the webview CSP (no unsafe-eval).
//
// The reply is split into top-level blocks so the view can memoize them:
// while streaming only the last block changes, so only it re-renders
// (performance rule 7).

import hljs from 'highlight.js/lib/common';
import MarkdownIt, { type Token } from 'markdown-it';

/** Exported for tests (render counting). */
export const md = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: false,
  // Fences nested in lists or quotes: highlighted, without the toolbar.
  highlight: (code, lang) => highlightCode(code, lang),
});

/** Highlighted, escaped HTML for `code`. Unknown languages are only escaped. */
export function highlightCode(code: string, lang: string): string {
  const language = lang && hljs.getLanguage(lang) ? lang : '';
  if (!language) return md.utils.escapeHtml(code);
  try {
    return hljs.highlight(code, { language, ignoreIllegals: true }).value;
  } catch {
    return md.utils.escapeHtml(code);
  }
}

export type MdBlock =
  | { kind: 'code'; source: string; lang: string; code: string }
  | { kind: 'html'; source: string; tokens: Token[]; env: Record<string, unknown> };

/** Parses `text` and groups the tokens into top-level blocks, each with its source lines. */
export function parseBlocks(text: string): MdBlock[] {
  const src = text.replace(/\r\n?/g, '\n');
  const env: Record<string, unknown> = {};
  const tokens = md.parse(src, env);
  const lines = src.split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;
  while (i < tokens.length) {
    const first = tokens[i]!;
    let end = i;
    if (first.nesting === 1) {
      while (end < tokens.length && !(tokens[end]!.level === first.level && tokens[end]!.nesting === -1)) end++;
    }
    const group = tokens.slice(i, end + 1);
    const source = first.map
      ? lines.slice(first.map[0], first.map[1]).join('\n')
      : group.map((t) => t.content).join('');
    if (group.length === 1 && (first.type === 'fence' || first.type === 'code_block')) {
      const lang = first.info.trim().split(/\s+/)[0] ?? '';
      blocks.push({ kind: 'code', source, lang, code: first.content.replace(/\n$/, '') });
    } else {
      blocks.push({ kind: 'html', source, tokens: group, env });
    }
    i = end + 1;
  }
  return blocks;
}

export function renderBlock(block: Extract<MdBlock, { kind: 'html' }>): string {
  return md.renderer.render(block.tokens, md.options, block.env);
}
