import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runGit } from './gitExec';
import { changesSince, headText, parsePorcelainZ, snapshotTurn } from './turnChanges';

let tmp: string;
let repo: string;

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args], {
    cwd: repo,
    windowsHide: true,
  });
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-turn-')));
  repo = path.join(tmp, 'repo');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', repo], { windowsHide: true });
  await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'a\n');
  await fs.writeFile(path.join(repo, 'src', 'b.ts'), 'b\n');
  await fs.writeFile(path.join(repo, '.gitignore'), 'out/\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const rel = (changes: { relative: string; kind: string }[]) => changes.map((c) => `${c.kind} ${c.relative}`).sort();

describe('per-turn git check', () => {
  it('reports files created or changed during the turn, from a subfolder cwd', async () => {
    const before = await snapshotTurn(path.join(repo, 'src'), { git: runGit });
    expect(before).toBeDefined();
    await fs.mkdir(path.join(repo, 'docs'));
    await fs.writeFile(path.join(repo, 'docs', 'ticket.md'), 'copied\n');
    await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'a2\n');
    await fs.mkdir(path.join(repo, 'out'));
    await fs.writeFile(path.join(repo, 'out', 'ignored.md'), 'x');
    const changes = await changesSince(before!, { git: runGit });
    expect(rel(changes)).toEqual(['modified src/a.ts', 'new docs/ticket.md']);
    const ticket = changes.find((c) => c.relative === 'docs/ticket.md')!;
    expect(path.normalize(ticket.path).toLowerCase()).toBe(path.join(repo, 'docs', 'ticket.md').toLowerCase());
  });

  it('reports an already-modified file only when it changed again (AC6)', async () => {
    await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'dirty before\n');
    await fs.writeFile(path.join(repo, 'notes.txt'), 'untracked before\n');
    const before = await snapshotTurn(repo, { git: runGit });
    expect(await changesSince(before!, { git: runGit })).toEqual([]);
    await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'changed again\n');
    await fs.rm(path.join(repo, 'src', 'b.ts'));
    expect(rel(await changesSince(before!, { git: runGit }))).toEqual(['deleted src/b.ts', 'modified src/a.ts']);
  });

  it('reports a dirty file reverted to HEAD', async () => {
    await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'dirty\n');
    const before = await snapshotTurn(repo, { git: runGit });
    await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'a\n');
    expect(rel(await changesSince(before!, { git: runGit }))).toEqual(['modified src/a.ts']);
  });

  it('skips a cwd that is not in a git repo (AC6)', async () => {
    const plain = path.join(tmp, 'plain');
    await fs.mkdir(plain);
    // Guard against the temp dir itself being inside a repo on this machine.
    const inRepo = (await runGit(['rev-parse', '--show-toplevel'], plain)).code === 0;
    if (!inRepo) expect(await snapshotTurn(plain, { git: runGit })).toBeUndefined();
  });

  it('reads the HEAD text of a file, undefined for a new one', async () => {
    expect(await headText(repo, 'src/a.ts', runGit)).toBe('a\n');
    expect(await headText(repo, 'docs/none.md', runGit)).toBeUndefined();
  });
});

describe('parsePorcelainZ', () => {
  it('parses entries, skipping the source path of renames', () => {
    expect(parsePorcelainZ('?? docs/a b.md\0R  new.ts\0old.ts\0 M src/x.ts\0')).toEqual([
      { code: '??', path: 'docs/a b.md' },
      { code: 'R ', path: 'new.ts' },
      { code: ' M', path: 'src/x.ts' },
    ]);
  });
});
