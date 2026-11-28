// Ranking of `@file` / `#context` suggestions (S-25). Pure: the host keeps
// one file list per session cwd (ui/chat/mentions.ts) and ranks it here on
// every keystroke, so typing never waits for a file search.
//
// Ranks, best first: file name starts with the query, file name contains
// it, path contains it, path contains its characters in order (fuzzy).
// Ties: shorter path, then alphabetical. Case-insensitive; `\` and `/` are
// the same. An empty query lists the shortest paths.

/** Most suggestions sent to the webview. */
export const MENTION_RESULTS_MAX = 50;

/** `paths` (forward slashes) that match `query`, best first, at most `max`. */
export function rankMentions(paths: readonly string[], query: string, max: number = MENTION_RESULTS_MAX): string[] {
  const q = query.trim().toLowerCase().replace(/\\/g, '/');
  const scored: { p: string; rank: number }[] = [];
  for (const p of paths) {
    const rank = rankOf(p.toLowerCase(), q);
    if (rank >= 0) scored.push({ p, rank });
  }
  scored.sort((a, b) => a.rank - b.rank || a.p.length - b.p.length || (a.p < b.p ? -1 : a.p > b.p ? 1 : 0));
  return scored.slice(0, max).map((s) => s.p);
}

function rankOf(path: string, q: string): number {
  if (!q) return 0;
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (base.startsWith(q)) return 0;
  if (base.includes(q)) return 1;
  if (path.includes(q)) return 2;
  let i = 0;
  for (const c of path) if (c === q[i] && ++i === q.length) return 3;
  return -1;
}
