// Copilot CLI / Agents window sessions: ~/.copilot/session-state/<id>/
// workspace.yaml (flat "key: value" lines: id, cwd, branch, summary,
// client_name, created_at, updated_at) and events.jsonl (the first
// user.message gives a title when there is no summary). No vscode.

import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type DiskSession, oneLine } from './types';

export function copilotRoot(): string {
  return join(process.env.COPILOT_HOME ?? join(homedir(), '.copilot'), 'session-state');
}

/** Flat YAML: top-level `key: value` only, quotes stripped. */
export function parseFlatYaml(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2]!.trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
      try {
        if (m[2]!.trim().startsWith('"')) v = JSON.parse(`"${v}"`) as string;
      } catch {
        // keep as is
      }
    }
    out[m[1]!] = v;
  }
  return out;
}

async function firstPrompt(eventsPath: string): Promise<string | undefined> {
  const fh = await open(eventsPath, 'r').catch(() => undefined);
  if (!fh) return undefined;
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, bytesRead).toString('utf8').split('\n')) {
      if (!line.includes('"user.message"')) continue;
      try {
        const o = JSON.parse(line) as { data?: { content?: string } };
        if (o.data?.content) return o.data.content;
      } catch {
        // cut line
      }
    }
    return undefined;
  } finally {
    await fh.close();
  }
}

export async function listCopilotSessions(since: Date, root = copilotRoot()): Promise<DiskSession[]> {
  let dirs: string[];
  try {
    dirs = (await readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
      .map((d) => d.name);
  } catch {
    return [];
  }
  const out: DiskSession[] = [];
  await Promise.all(
    dirs.map(async (id) => {
      const dir = join(root, id);
      try {
        const ws = join(dir, 'workspace.yaml');
        const y = parseFlatYaml(await readFile(ws, 'utf8'));
        const events = join(dir, 'events.jsonl');
        const evStat = await stat(events).catch(() => undefined);
        const updated = evStat?.mtime.toISOString() ?? y.updated_at ?? (await stat(ws)).mtime.toISOString();
        if (new Date(updated) < since) return;
        const prompt = y.summary ? undefined : await firstPrompt(events);
        // A session nobody wrote in yet (no summary, no prompt) is not shown.
        if (!y.summary && !prompt) return;
        out.push({
          provider: 'copilot',
          id: y.id || id,
          title: oneLine(y.summary || prompt || id),
          cwd: y.cwd ?? '',
          branch: y.branch || undefined,
          created: y.created_at,
          updated,
          path: dir,
          client: y.last_client_name || y.client_name,
        });
      } catch {
        // no workspace.yaml: not a session
      }
    }),
  );
  return out;
}
