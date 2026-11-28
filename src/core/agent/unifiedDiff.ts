// Unified diff of two texts (S-22). Pure. Used for the edit permission
// prompt and for `fileEdit` transcript turns (always stored as a unified
// diff); S-23 can reuse it. Line endings are ignored (CRLF = LF).
//
// Common leading/trailing lines are trimmed first; the middle is diffed by
// LCS when it is small enough (≤ ~1M cells), otherwise it is shown as one
// replaced block. Good enough for review, never quadratic on big files.

const CONTEXT = 3;
const MAX_CELLS = 1_000_000;

type Op = { t: ' ' | '-' | '+'; line: string };

export interface DiffOptions {
  /** Path shown in the `---` / `+++` header. */
  path?: string;
  /** Lines of context around changes (default 3). */
  context?: number;
}

/** Unified diff from `before` to `after`; '' when they are equal. `before` undefined = a new file. */
export function unifiedDiff(before: string | undefined, after: string | undefined, o: DiffOptions = {}): string {
  const a = before === undefined ? [] : splitLines(before);
  const b = after === undefined ? [] : splitLines(after);
  const ops = diffLines(a, b);
  if (!ops.some((op) => op.t !== ' ')) return '';
  const name = (o.path ?? 'file').replace(/\\/g, '/');
  const header = [
    before === undefined ? '--- /dev/null' : `--- a/${name}`,
    after === undefined ? '+++ /dev/null' : `+++ b/${name}`,
  ];
  return [...header, ...hunks(ops, o.context ?? CONTEXT)].join('\n') + '\n';
}

/** Counts of added and removed lines in a unified diff. */
export function diffStat(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  return { added, removed };
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function diffLines(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const ops: Op[] = a.slice(0, start).map((line) => ({ t: ' ', line }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length <= MAX_CELLS) ops.push(...lcs(midA, midB));
  else ops.push(...midA.map((line): Op => ({ t: '-', line })), ...midB.map((line): Op => ({ t: '+', line })));
  for (const line of a.slice(endA)) ops.push({ t: ' ', line });
  return ops;
}

function lcs(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  if (!n) return b.map((line) => ({ t: '+', line }));
  if (!m) return a.map((line) => ({ t: '-', line }));
  // dp[i][j] = LCS length of a[i..] and b[j..], flattened.
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1]! + 1 : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
  }
  const out: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ t: ' ', line: a[i]! });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) out.push({ t: '-', line: a[i++]! });
    else out.push({ t: '+', line: b[j++]! });
  }
  while (i < n) out.push({ t: '-', line: a[i++]! });
  while (j < m) out.push({ t: '+', line: b[j++]! });
  return out;
}

function hunks(ops: Op[], context: number): string[] {
  const out: string[] = [];
  // Old/new line number (1-based) at each op index.
  const oldAt: number[] = [];
  const newAt: number[] = [];
  let o = 1;
  let n = 1;
  for (const op of ops) {
    oldAt.push(o);
    newAt.push(n);
    if (op.t !== '+') o++;
    if (op.t !== '-') n++;
  }
  let i = 0;
  while (i < ops.length) {
    while (i < ops.length && ops[i]!.t === ' ') i++;
    if (i >= ops.length) break;
    const from = Math.max(0, i - context);
    let end = i;
    // Extend while the next change is within 2 × context lines.
    for (;;) {
      while (end < ops.length && ops[end]!.t !== ' ') end++;
      let k = end;
      while (k < ops.length && ops[k]!.t === ' ' && k - end < 2 * context + 1) k++;
      if (k < ops.length && ops[k]!.t !== ' ' && k - end <= 2 * context) end = k;
      else break;
    }
    const to = Math.min(ops.length, end + context);
    const slice = ops.slice(from, to);
    const oldLen = slice.filter((x) => x.t !== '+').length;
    const newLen = slice.filter((x) => x.t !== '-').length;
    const oldStart = oldLen ? oldAt[from]! : oldAt[from]! - 1;
    const newStart = newLen ? newAt[from]! : newAt[from]! - 1;
    out.push(`@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`);
    for (const x of slice) out.push(`${x.t}${x.line}`);
    i = to;
  }
  return out;
}
