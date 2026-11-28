// Splits a markdown file into its YAML front-matter and body.
// No vscode import: core/ is unit-tested in plain Node.
//
// The body is returned exactly as it appears in the file (byte-for-byte,
// original line endings), so writers (S-03, S-07) can replace only the
// front-matter and keep hand-written notes untouched.

export interface SplitResult {
  /** Front-matter text between the fences, normalised to LF. Undefined if the file has none. */
  readonly frontMatter: string | undefined;
  /** Everything after the closing fence line, unchanged. Whole file (minus BOM) if no front-matter. */
  readonly body: string;
  /** Line ending used by the opening fence; writers reuse it. */
  readonly eol: '\n' | '\r\n';
  /** True if the file started with a UTF-8 BOM. */
  readonly bom: boolean;
}

const OPEN = /^---[ \t]*(\r?\n)/;
const CLOSE = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/gm;

export function splitFrontMatter(text: string): SplitResult {
  const bom = text.charCodeAt(0) === 0xfeff;
  const src = bom ? text.slice(1) : text;
  const open = OPEN.exec(src);
  if (!open) {
    return { frontMatter: undefined, body: src, eol: src.includes('\r\n') ? '\r\n' : '\n', bom };
  }
  const eol = open[1] === '\r\n' ? '\r\n' : '\n';
  const start = open[0].length;
  CLOSE.lastIndex = start;
  const close = CLOSE.exec(src);
  if (!close) {
    // Unterminated fence: treat the whole file as body, no front-matter.
    return { frontMatter: undefined, body: src, eol, bom };
  }
  const raw = src.slice(start, close.index);
  return {
    frontMatter: raw.replace(/\r\n/g, '\n'),
    body: src.slice(close.index + close[0].length),
    eol,
    bom,
  };
}
