// Claude Code sessions: ~/.claude/projects/<folder>/<sessionId>.jsonl, one
// JSON object per line. Only the first and last 64 KB of each file are read:
// the head has the folder, branch and first prompt, the tail the newest title
// and time. Subagent transcripts (in subfolders) are skipped. No vscode.

import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type DiskSession, oneLine } from './types';

const CHUNK = 64 * 1024;

export function claudeRoot(): string {
  return join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
}

async function headAndTail(path: string, size: number): Promise<{ head: string; tail: string }> {
  const fh = await open(path, 'r');
  try {
    const read = async (pos: number, len: number) => {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      return buf.subarray(0, bytesRead).toString('utf8');
    };
    const head = await read(0, Math.min(CHUNK, size));
    const tail = size > CHUNK ? await read(Math.max(CHUNK, size - CHUNK), Math.min(CHUNK, size - CHUNK)) : '';
    return { head, tail };
  } finally {
    await fh.close();
  }
}

function lines(text: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      out.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // a line cut by the chunk boundary
    }
  }
  return out;
}

function userText(o: Record<string, unknown>): string | undefined {
  if (o.type !== 'user' || o.isMeta || o.isSidechain) return undefined;
  const content = (o.message as { content?: unknown } | undefined)?.content;
  let text: string | undefined;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    const block = content.find((b: { type?: string }) => b?.type === 'text') as { text?: string } | undefined;
    text = block?.text;
  }
  if (!text || /^\s*<(command-|local-command|system-reminder)/.test(text)) return undefined;
  return text;
}

/** Parses one transcript; undefined when it has no prompt of the user's. */
export function parseClaudeTranscript(
  id: string,
  path: string,
  head: string,
  tail: string,
  mtime: Date,
): DiskSession | undefined {
  const all = [...lines(head), ...lines(tail)];
  let cwd: string | undefined;
  let branch: string | undefined;
  let created: string | undefined;
  let firstPrompt: string | undefined;
  let customTitle: string | undefined;
  let aiTitle: string | undefined;
  for (const o of all) {
    if (!cwd && typeof o.cwd === 'string') cwd = o.cwd;
    if (typeof o.gitBranch === 'string' && o.gitBranch) branch = o.gitBranch;
    if (!created && typeof o.timestamp === 'string') created = o.timestamp;
    if (!firstPrompt) firstPrompt = userText(o);
    if (o.type === 'custom-title' && typeof o.customTitle === 'string') customTitle = o.customTitle;
    if (o.type === 'ai-title' && typeof o.aiTitle === 'string') aiTitle = o.aiTitle;
    if (o.type === 'summary' && typeof o.summary === 'string') aiTitle ??= o.summary;
  }
  if (!cwd || !firstPrompt) return undefined;
  return {
    provider: 'claude',
    id,
    title: oneLine(customTitle ?? aiTitle ?? firstPrompt),
    cwd,
    branch: branch === 'HEAD' ? undefined : branch,
    created,
    updated: mtime.toISOString(),
    path,
  };
}

export async function listClaudeSessions(since: Date, root = claudeRoot()): Promise<DiskSession[]> {
  let folders: string[];
  try {
    folders = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const out: DiskSession[] = [];
  await Promise.all(
    folders.map(async (folder) => {
      const dir = join(root, folder);
      let files: string[];
      try {
        files = (await readdir(dir)).filter((f) => f.endsWith('.jsonl'));
      } catch {
        return;
      }
      for (const file of files) {
        const path = join(dir, file);
        try {
          const st = await stat(path);
          if (st.mtime < since) continue;
          const { head, tail } = await headAndTail(path, st.size);
          const s = parseClaudeTranscript(file.slice(0, -'.jsonl'.length), path, head, tail, st.mtime);
          if (s) out.push(s);
        } catch {
          // unreadable or vanished: skip
        }
      }
    }),
  );
  return out;
}
