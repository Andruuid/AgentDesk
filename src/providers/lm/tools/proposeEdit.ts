// `propose_edit` (S-22): the model proposes a whole new file content or one
// search/replace; AgentDesk shows the diff in an inline permission prompt
// (Approve / Deny / Always for this session) and only then applies it.
// Applying needs vscode (`workspace.applyEdit(WorkspaceEdit)`, undoable), so
// it is injected (`EditApplier`; lmProvider.ts implements it).
//
// Writes are allowed only under the session cwd (PathPolicy write roots),
// never into the vault context folders. Before applying, the file is read
// again: if it changed while the prompt was open, nothing is applied and
// the model is told to propose again. After the write a `fileEdit`
// (`phase: 'applied'`, absolute path, before/after, unified diff) is
// emitted for the transcript and files touched (S-23).
//
// Unsaved changes (S-23 fix): when the file is open with unsaved changes,
// the edit is applied to the open editor (on top of those changes, which
// the diff already includes) but not saved, so the user's unsaved work is
// never written to disk behind their back. The tool result says so; the
// next read sees the editor text. A file without unsaved changes is saved.

import { promises as fs } from 'node:fs';
import { z } from 'zod';
import type { PathPolicy } from '../../../core/agent/pathPolicy';
import { diffStat, unifiedDiff } from '../../../core/agent/unifiedDiff';
import type { LoopTool, ToolOutcome } from '../toolLoop';
import { invalid, pathOf } from './readOnlyTools';

export interface ProposedEdit {
  /** Absolute real path. */
  path: string;
  op: 'create' | 'edit';
  before?: string;
  after: string;
}

export interface ApplyResult {
  /** False: applied in an editor that had unsaved changes, left unsaved. */
  saved: boolean;
}

export interface EditApplier {
  /** The text of an open editor for `path` (unsaved changes included), or undefined to read the disk. */
  read?(path: string): Promise<string | undefined>;
  /**
   * Applies the edit and saves it, unless the file's editor had unsaved
   * changes before (then `saved: false`). Throws when it could not be applied.
   */
  apply(edit: ProposedEdit): Promise<ApplyResult>;
}

const MAX_CONTENT = 2 * 1024 * 1024;

const input = z
  .object({
    path: z.string().min(1),
    content: z.string().max(MAX_CONTENT).optional(),
    search: z.string().min(1).optional(),
    replace: z.string().max(MAX_CONTENT).optional(),
  })
  .refine((v) => (v.content !== undefined) !== (v.search !== undefined), {
    message: 'give either content (the whole new file) or search + replace',
  })
  .refine((v) => v.search === undefined || v.replace !== undefined, { message: 'search needs replace' });

export const NOT_SAVED_NOTE =
  ' in the open editor, not saved: the file had unsaved changes, so the user saves it. Reads return the editor text.';

export const DENIED_OUTPUT = 'denied: the user rejected this edit; nothing was changed.';

export function proposeEditTool(policy: PathPolicy, applier: EditApplier): LoopTool {
  const current = async (p: string, exists: boolean): Promise<string | undefined> => {
    const open = await applier.read?.(p);
    if (open !== undefined) return open;
    return exists ? fs.readFile(p, 'utf8') : undefined;
  };
  return {
    kind: 'edit',
    def: {
      name: 'propose_edit',
      description:
        'Propose a change to one file in the session folder. Give either `content` (the complete new file, also for a new file) or `search` (exact text that occurs once) and `replace`. The user approves or denies it; the result says which.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path, relative to the session folder or absolute.' },
          content: { type: 'string', description: 'The complete new content of the file.' },
          search: { type: 'string', description: 'Exact existing text to replace (must occur exactly once).' },
          replace: { type: 'string', description: 'Replacement for `search`.' },
        },
        required: ['path'],
      },
    },
    title: (i) => `Edit ${pathOf(i) ?? 'file'}`,
    async run(raw, ctx): Promise<ToolOutcome> {
      const parsed = input.safeParse(raw);
      if (!parsed.success) return invalid(parsed.error);
      const { content, search, replace } = parsed.data;
      const d = await policy.resolve(parsed.data.path, 'write');
      if (!d.ok) return { ok: false, output: d.reason };
      if (d.exists && (await fs.stat(d.path)).isDirectory()) {
        return { ok: false, output: `error: ${d.relative} is a folder` };
      }
      const before = await current(d.path, d.exists);
      let after: string;
      if (search !== undefined) {
        if (before === undefined) return { ok: false, output: `error: ${d.relative} does not exist; give content` };
        const n = count(before, search);
        if (n !== 1) {
          return {
            ok: false,
            output: `error: search text found ${n} times in ${d.relative}; it must occur exactly once`,
          };
        }
        const at = before.indexOf(search);
        after = before.slice(0, at) + replace! + before.slice(at + search.length);
      } else {
        after = content!;
      }
      if (before === after) return { ok: true, output: `no change: ${d.relative} already has this content.` };
      const op = before === undefined ? 'create' : 'edit';
      const diff = unifiedDiff(before, after, { path: d.relative });
      const stat = diffStat(diff);
      const decision = await ctx.permissions.request({
        kind: 'edit',
        tool: 'propose_edit',
        callId: ctx.callId,
        title: `${op === 'create' ? 'Create' : 'Edit'} ${d.relative}`,
        detail: `+${stat.added} −${stat.removed} lines`,
        path: d.path,
        diff,
        content: after,
      });
      if (decision === 'deny') return { ok: false, output: DENIED_OUTPUT };
      const now = await current(d.path, await exists(d.path));
      if (now !== before) {
        return {
          ok: false,
          output: `error: ${d.relative} changed while waiting for approval; read it and propose again.`,
        };
      }
      const { saved } = await applier.apply({ path: d.path, op, ...(before !== undefined ? { before } : {}), after });
      ctx.emit({
        type: 'fileEdit',
        callId: ctx.callId,
        path: d.path,
        op,
        phase: 'applied',
        ...(before !== undefined ? { before } : {}),
        after,
        diff,
      });
      const verb = op === 'create' ? 'created' : 'edited';
      const applied = `applied: ${verb} ${d.relative} (+${stat.added} −${stat.removed} lines)`;
      return { ok: true, output: saved ? `${applied}.` : `${applied}${NOT_SAVED_NOTE}` };
    },
  };
}

function count(text: string, needle: string): number {
  let n = 0;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) n++;
  return n;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
