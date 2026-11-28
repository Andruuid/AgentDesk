// Read-only agent tools for the vscode.lm loop (S-22): `read_file`,
// `list_files`, `search_text`. Every path goes through the PathPolicy
// (session cwd + context folders; symlink escapes denied). Reads inside the
// allowed roots never ask for permission (the policy is the gate), the
// same as Claude inside its cwd (docs/provider-events.md, open question
// S-22/S-36/S-38). Walks never follow symlinks/junctions and skip `.git`
// and `node_modules`.

import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import type { PathPolicy } from '../../../core/agent/pathPolicy';
import type { LoopTool, ToolOutcome } from '../toolLoop';

export const READ_LIMITS = {
  /** read_file refuses bigger files. */
  maxReadBytes: 5 * 1024 * 1024,
  /** list_files stops after this many entries. */
  maxListEntries: 2_000,
  maxListDepth: 8,
  /** search_text: files scanned, file size, matches returned, characters per match line. */
  maxSearchFiles: 5_000,
  maxSearchFileBytes: 1024 * 1024,
  maxSearchResults: 200,
  maxLineChars: 240,
};

const SKIP_DIRS = new Set(['.git', 'node_modules']);

const readInput = z.object({
  path: z.string(),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
});
const listInput = z.object({ path: z.string().optional(), recursive: z.boolean().optional() });
const searchInput = z.object({
  query: z.string().min(1),
  path: z.string().optional(),
  isRegex: z.boolean().optional(),
  caseSensitive: z.boolean().optional(),
});

export function readOnlyTools(policy: PathPolicy): LoopTool[] {
  return [readFileTool(policy), listFilesTool(policy), searchTextTool(policy)];
}

/** Appended to the system context: where the tools may look. */
export function toolPreamble(cwd: string, extraReadDirs: readonly string[]): string {
  const extra = extraReadDirs.length
    ? ` You may also read the work item's context folders: ${extraReadDirs.join(', ')}.`
    : '';
  return (
    `You can use tools. The session folder is ${cwd}; relative paths are relative to it.${extra} ` +
    'Use read_file, list_files and search_text to look at files before answering questions about them. ' +
    'To change a file, call propose_edit; the user approves or denies each edit. ' +
    'Paths outside these folders are denied.'
  );
}

function readFileTool(policy: PathPolicy): LoopTool {
  return {
    kind: 'read',
    def: {
      name: 'read_file',
      description:
        'Read a text file in the session folder or the context folders. Optionally only lines startLine..endLine (1-based, inclusive).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path, relative to the session folder or absolute.' },
          startLine: { type: 'number', description: 'First line to return (1-based).' },
          endLine: { type: 'number', description: 'Last line to return (inclusive).' },
        },
        required: ['path'],
      },
    },
    title: (input) => `Read ${pathOf(input) ?? 'file'}`,
    async run(input) {
      const parsed = readInput.safeParse(input);
      if (!parsed.success) return invalid(parsed.error);
      const { startLine, endLine } = parsed.data;
      const d = await policy.resolve(parsed.data.path, 'read');
      if (!d.ok) return { ok: false, output: d.reason };
      if (!d.exists) return { ok: false, output: `error: ${parsed.data.path} does not exist` };
      const stat = await fs.stat(d.path);
      if (stat.isDirectory()) return { ok: false, output: `error: ${parsed.data.path} is a folder; use list_files` };
      if (stat.size > READ_LIMITS.maxReadBytes) {
        return { ok: false, output: `error: ${parsed.data.path} is too large to read (${stat.size} bytes)` };
      }
      const buf = await fs.readFile(d.path);
      if (isBinary(buf)) return { ok: false, output: `error: ${parsed.data.path} is a binary file` };
      const text = buf.toString('utf8');
      if (startLine === undefined && endLine === undefined) return { ok: true, output: text };
      const lines = text.split(/\r?\n/);
      const from = startLine ?? 1;
      const to = Math.min(endLine ?? lines.length, lines.length);
      if (from > to) return { ok: false, output: `error: the file has ${lines.length} lines` };
      return { ok: true, output: lines.slice(from - 1, to).join('\n') };
    },
  };
}

function listFilesTool(policy: PathPolicy): LoopTool {
  return {
    kind: 'read',
    def: {
      name: 'list_files',
      description:
        'List the files and folders in a folder (folders end with "/"). recursive: true lists subfolders too (skips .git and node_modules).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Folder path; default: the session folder.' },
          recursive: { type: 'boolean' },
        },
      },
    },
    title: (input) => `List ${pathOf(input) ?? '.'}`,
    async run(input, ctx) {
      const parsed = listInput.safeParse(input ?? {});
      if (!parsed.success) return invalid(parsed.error);
      const shown = parsed.data.path?.trim() || '.';
      const d = await policy.resolve(shown, 'read');
      if (!d.ok) return { ok: false, output: d.reason };
      if (!d.exists) return { ok: false, output: `error: ${shown} does not exist` };
      if (!(await fs.stat(d.path)).isDirectory()) return { ok: false, output: `error: ${shown} is a file` };
      const out: string[] = [];
      let more = false;
      for await (const e of walk(d.path, parsed.data.recursive ? READ_LIMITS.maxListDepth : 1, ctx.signal)) {
        if (out.length >= READ_LIMITS.maxListEntries) {
          more = true;
          break;
        }
        out.push(e.dir ? `${e.rel}/` : e.rel);
      }
      if (!out.length) return { ok: true, output: `${shown} is empty.` };
      if (more) out.push(`… (stopped after ${READ_LIMITS.maxListEntries} entries)`);
      return { ok: true, output: out.join('\n') };
    },
  };
}

function searchTextTool(policy: PathPolicy): LoopTool {
  return {
    kind: 'search',
    def: {
      name: 'search_text',
      description:
        'Search text files for a string (or a regular expression with isRegex: true). Returns "path:line: text" lines.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          path: { type: 'string', description: 'Folder or file to search; default: the session folder.' },
          isRegex: { type: 'boolean' },
          caseSensitive: { type: 'boolean' },
        },
        required: ['query'],
      },
    },
    title: (input) => `Search "${String((input as { query?: unknown } | undefined)?.query ?? '')}"`,
    async run(input, ctx) {
      const parsed = searchInput.safeParse(input);
      if (!parsed.success) return invalid(parsed.error);
      const { query, isRegex, caseSensitive } = parsed.data;
      const shown = parsed.data.path?.trim() || '.';
      let re: RegExp;
      try {
        re = new RegExp(isRegex ? query : escapeRegex(query), caseSensitive ? '' : 'i');
      } catch (err) {
        return { ok: false, output: `error: invalid regular expression (${(err as Error).message})` };
      }
      const d = await policy.resolve(shown, 'read');
      if (!d.ok) return { ok: false, output: d.reason };
      if (!d.exists) return { ok: false, output: `error: ${shown} does not exist` };
      const isDir = (await fs.stat(d.path)).isDirectory();
      const files = isDir ? walk(d.path, READ_LIMITS.maxListDepth, ctx.signal) : single(path.basename(d.path));
      const base = isDir ? d.path : path.dirname(d.path);
      const hits: string[] = [];
      let scanned = 0;
      let truncated = false;
      for await (const f of files) {
        if (f.dir || f.link) continue;
        if (++scanned > READ_LIMITS.maxSearchFiles || hits.length >= READ_LIMITS.maxSearchResults) {
          truncated = true;
          break;
        }
        const abs = path.join(base, f.rel);
        let buf: Buffer;
        try {
          if ((await fs.stat(abs)).size > READ_LIMITS.maxSearchFileBytes) continue;
          buf = await fs.readFile(abs);
        } catch {
          continue;
        }
        if (isBinary(buf)) continue;
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < READ_LIMITS.maxSearchResults; i++) {
          const line = lines[i]!;
          if (re.test(line)) hits.push(`${f.rel}:${i + 1}: ${clip(line.trim(), READ_LIMITS.maxLineChars)}`);
        }
      }
      if (!hits.length) return { ok: true, output: `No matches for "${query}" in ${shown}.` };
      if (truncated || hits.length >= READ_LIMITS.maxSearchResults) hits.push('… (more matches not shown)');
      return { ok: true, output: hits.join('\n') };
    },
  };
}

interface WalkEntry {
  /** Relative to the walked folder, forward slashes. */
  rel: string;
  dir: boolean;
  /** A symlink or junction: listed, never followed or read (it may point outside the roots). */
  link?: boolean;
}

/** Entries under `root`, breadth-first, sorted per folder; symlinks are listed but never followed. */
async function* walk(root: string, maxDepth: number, signal: AbortSignal): AsyncGenerator<WalkEntry> {
  let level: string[] = [''];
  for (let depth = 0; depth < maxDepth && level.length; depth++) {
    const next: string[] = [];
    for (const rel of level) {
      if (signal.aborted) return;
      let entries: Dirent[];
      try {
        entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        const dir = e.isDirectory();
        if (dir && SKIP_DIRS.has(e.name)) continue;
        const link = e.isSymbolicLink();
        yield link ? { rel: childRel, dir, link } : { rel: childRel, dir };
        if (dir && !link) next.push(childRel);
      }
    }
    level = next;
  }
}

async function* single(name: string): AsyncGenerator<WalkEntry> {
  yield { rel: name, dir: false };
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function pathOf(input: unknown): string | undefined {
  const p = (input as { path?: unknown } | undefined)?.path;
  return typeof p === 'string' && p.trim() ? p.trim() : undefined;
}

export function invalid(error: z.ZodError): ToolOutcome {
  return { ok: false, output: `error: invalid input (${z.prettifyError(error).replace(/\n/g, ' ')})` };
}
