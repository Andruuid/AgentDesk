import type { Provider } from '../shared/protocol';

/** One agent session found on disk. No vscode import. */
export interface DiskSession {
  provider: Provider;
  id: string;
  title: string;
  cwd: string;
  branch?: string;
  created?: string;
  updated: string;
  /** The file or folder the session lives in. */
  path: string;
  client?: string;
}

/** Project name from a working folder: the repo folder, skipping agent worktree folders. */
export function projectOf(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  const wt = parts.findIndex((p, i) => (p === '.claude' || p === '.copilot') && parts[i + 1] === 'worktrees');
  const base = wt > 0 ? parts.slice(0, wt) : parts;
  return base.at(-1) ?? cwd;
}

export function oneLine(text: string, max = 90): string {
  const s = text.replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
