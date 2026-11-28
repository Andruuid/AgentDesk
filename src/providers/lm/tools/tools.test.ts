import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PathPolicy } from '../../../core/agent/pathPolicy';
import { PermissionBroker } from '../../../core/agent/permissionBroker';
import type { LoopTool, ToolContext } from '../toolLoop';
import { NOT_SAVED_NOTE, proposeEditTool } from './proposeEdit';
import { readOnlyTools } from './readOnlyTools';

let tmp: string;
let repo: string;
let context: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-tools-')));
  repo = path.join(tmp, 'repo');
  context = path.join(tmp, 'context');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.mkdir(path.join(repo, '.git'), { recursive: true });
  await fs.mkdir(path.join(tmp, 'outside'), { recursive: true });
  await fs.mkdir(context, { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'line1\r\nconst needle = 1;\r\nline3\r\n');
  await fs.writeFile(path.join(repo, '.git', 'HEAD'), 'needle');
  await fs.writeFile(path.join(repo, 'bin.dat'), Buffer.from([1, 0, 2]));
  await fs.writeFile(path.join(context, 'ticket.md'), 'needle in context\n');
  await fs.writeFile(path.join(tmp, 'outside', 'secret.txt'), 'needle secret\n');
  await fs.symlink(path.join(tmp, 'outside'), path.join(repo, 'link'), 'junction');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function setup(): { tools: Map<string, LoopTool>; ctx: ToolContext } {
  const policy = new PathPolicy({ readRoots: [repo, context], writeRoots: [repo] });
  const list = [...readOnlyTools(policy), proposeEditTool(policy, { apply: async () => ({ saved: true }) })];
  const ctx: ToolContext = {
    callId: 'c1',
    signal: new AbortController().signal,
    permissions: new PermissionBroker({ emit: () => {} }),
    emit: () => {},
  };
  return { tools: new Map(list.map((t) => [t.def.name, t])), ctx };
}

describe('read-only tools', () => {
  it('read_file reads whole files, line ranges and context files; refuses binaries and escapes', async () => {
    const { tools, ctx } = setup();
    const read = tools.get('read_file')!;
    expect(await read.run({ path: 'src/a.ts' }, ctx)).toMatchObject({
      ok: true,
      output: expect.stringContaining('needle'),
    });
    expect(await read.run({ path: 'src/a.ts', startLine: 2, endLine: 3 }, ctx)).toEqual({
      ok: true,
      output: 'const needle = 1;\nline3',
    });
    expect((await read.run({ path: path.join(context, 'ticket.md') }, ctx)).ok).toBe(true);
    expect((await read.run({ path: 'bin.dat' }, ctx)).output).toContain('binary');
    expect((await read.run({ path: 'link/secret.txt' }, ctx)).output).toMatch(/^denied/);
    expect((await read.run({}, ctx)).output).toContain('invalid input');
  });

  it('list_files lists folders with "/" and skips .git; symlinks are not followed', async () => {
    const { tools, ctx } = setup();
    const out = (await tools.get('list_files')!.run({ recursive: true }, ctx)).output.split('\n');
    expect(out).toEqual(expect.arrayContaining(['src/', 'src/a.ts', 'bin.dat', 'link']));
    expect(out.some((l) => l.includes('.git') || l.includes('secret'))).toBe(false);
  });

  it('search_text finds matches with path:line, skipping .git, binaries and symlinks', async () => {
    const { tools, ctx } = setup();
    const search = tools.get('search_text')!;
    expect((await search.run({ query: 'NEEDLE' }, ctx)).output).toBe('src/a.ts:2: const needle = 1;');
    expect((await search.run({ query: 'needle', path: context }, ctx)).output).toBe('ticket.md:1: needle in context');
    expect((await search.run({ query: 'n[e]+dle\\s=', isRegex: true }, ctx)).output).toContain('src/a.ts:2');
    expect((await search.run({ query: '(', isRegex: true }, ctx)).output).toContain('invalid regular expression');
  });
});

describe('propose_edit input checks', () => {
  it('refuses writes into the context folder, ambiguous search text and mixed input', async () => {
    const { tools, ctx } = setup();
    const edit = tools.get('propose_edit')!;
    expect((await edit.run({ path: path.join(context, 'ticket.md'), content: 'x' }, ctx)).output).toMatch(/^denied/);
    expect((await edit.run({ path: 'src/a.ts', search: 'line', replace: 'x' }, ctx)).output).toContain('2 times');
    expect((await edit.run({ path: 'src/a.ts', content: 'x', search: 'a', replace: 'b' }, ctx)).output).toContain(
      'invalid input',
    );
  });
});

describe('propose_edit with unsaved changes (S-23 fix)', () => {
  it('reports an edit applied to a dirty editor as not saved, and a clean one as applied', async () => {
    const approve = { request: async () => 'allow' } as unknown as PermissionBroker;
    const ctx: ToolContext = {
      callId: 'c1',
      signal: new AbortController().signal,
      permissions: approve,
      emit: () => {},
    };
    const policy = new PathPolicy({ readRoots: [repo], writeRoots: [repo] });
    const dirty = '1\n';
    const run = (saved: boolean) =>
      proposeEditTool(policy, { read: async () => dirty, apply: async () => ({ saved }) }).run(
        { path: 'src/a.ts', content: '2\n' },
        ctx,
      );
    const unsaved = await run(false);
    expect(unsaved).toEqual({ ok: true, output: `applied: edited src/a.ts (+1 −1 lines)${NOT_SAVED_NOTE}` });
    expect((await run(true)).output).toBe('applied: edited src/a.ts (+1 −1 lines).');
  });
});
