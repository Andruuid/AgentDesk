import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runGit } from './gitExec';
import {
  createRepoLocalContext,
  hasContextExclude,
  NotAGitRepoError,
  REPO_CONTEXT_DIR,
  REPO_CONTEXT_EXCLUDE_ENTRY,
  withContextExclude,
} from './localExclude';

let tmp: string;
let repo: string;
const GITIGNORE = 'out/\r\nnode_modules/'; // CRLF, no trailing newline: must stay byte-identical

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'core.autocrlf=false', '-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args],
    { cwd, windowsHide: true, encoding: 'utf8' },
  );
}

const exclude = (gitDir: string) => fs.readFile(path.join(gitDir, 'info', 'exclude'), 'utf8');
const entryCount = (content: string) =>
  content.split(/\r?\n/).filter((l) => l.trim() === REPO_CONTEXT_EXCLUDE_ENTRY).length;
const same = (a: string, b: string) => path.normalize(a).toLowerCase() === path.normalize(b).toLowerCase();

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-exclude-')));
  repo = path.join(tmp, 'repo');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', repo], { windowsHide: true });
  await fs.writeFile(path.join(repo, '.gitignore'), GITIGNORE);
  await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('withContextExclude', () => {
  it('appends once, keeps CRLF and fixes a missing trailing newline', () => {
    expect(withContextExclude('')).toBe(`${REPO_CONTEXT_EXCLUDE_ENTRY}\n`);
    expect(withContextExclude('# x\n')).toBe(`# x\n${REPO_CONTEXT_EXCLUDE_ENTRY}\n`);
    expect(withContextExclude('# x\r\n*.log')).toBe(`# x\r\n*.log\r\n${REPO_CONTEXT_EXCLUDE_ENTRY}\r\n`);
    expect(withContextExclude(`# x\r\n${REPO_CONTEXT_EXCLUDE_ENTRY}\r\n`)).toBeUndefined();
    expect(hasContextExclude('  .agentdesk-context  ')).toBe(true);
    expect(hasContextExclude('# /.agentdesk-context/')).toBe(false);
  });
});

describe('createRepoLocalContext', () => {
  it('creates the folder, excludes it locally, git status stays clean, .gitignore untouched', async () => {
    const result = await createRepoLocalContext(runGit, path.join(repo, 'src'));
    expect(same(result.topLevel, repo)).toBe(true);
    expect(same(result.folder, path.join(repo, REPO_CONTEXT_DIR))).toBe(true);
    expect(same(result.excludeFile, path.join(repo, '.git', 'info', 'exclude'))).toBe(true);
    expect(result.added).toBe(true);
    expect((await fs.stat(result.folder)).isDirectory()).toBe(true);
    expect(entryCount(await exclude(path.join(repo, '.git')))).toBe(1);

    await fs.writeFile(path.join(result.folder, 'notes.md'), 'secret\n');
    expect(git(repo, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    expect(await fs.readFile(path.join(repo, '.gitignore'), 'utf8')).toBe(GITIGNORE);
  });

  it('does not duplicate the entry on a second run', async () => {
    await createRepoLocalContext(runGit, repo);
    const second = await createRepoLocalContext(runGit, repo);
    expect(second.added).toBe(false);
    expect(entryCount(await exclude(path.join(repo, '.git')))).toBe(1);
    expect(await fs.readFile(path.join(repo, '.gitignore'), 'utf8')).toBe(GITIGNORE);
  });

  it('creates info/ when it is missing', async () => {
    await fs.rm(path.join(repo, '.git', 'info'), { recursive: true, force: true });
    const result = await createRepoLocalContext(runGit, repo);
    expect(result.added).toBe(true);
    expect(entryCount(await exclude(path.join(repo, '.git')))).toBe(1);
  });

  it('writes to the common git dir from a linked worktree', async () => {
    const wt = path.join(tmp, 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'feature/x', wt);
    const result = await createRepoLocalContext(runGit, wt);
    expect(same(result.excludeFile, path.join(repo, '.git', 'info', 'exclude'))).toBe(true);
    expect(same(result.folder, path.join(wt, REPO_CONTEXT_DIR))).toBe(true);
    expect(entryCount(await exclude(path.join(repo, '.git')))).toBe(1);

    await fs.writeFile(path.join(result.folder, 'notes.md'), 'secret\n');
    expect(git(wt, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    expect(await fs.readFile(path.join(wt, '.gitignore'), 'utf8')).toBe(GITIGNORE);
  });

  it('refuses a folder outside any repo', async () => {
    const plain = path.join(tmp, 'plain');
    await fs.mkdir(plain);
    if ((await runGit(['rev-parse', '--show-toplevel'], plain)).code === 0) return; // tmp itself inside a repo
    await expect(createRepoLocalContext(runGit, plain)).rejects.toBeInstanceOf(NotAGitRepoError);
  });
});
