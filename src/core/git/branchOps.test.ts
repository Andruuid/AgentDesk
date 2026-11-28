import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { branchExists, createBranch, GitCommandError } from './branchOps';
import { runGit } from './gitExec';

let tmp: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args], {
    cwd,
    windowsHide: true,
    encoding: 'utf8',
  }).trim();
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-branch-')));
  repo = path.join(tmp, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { windowsHide: true });
  await fs.writeFile(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('createBranch', () => {
  it('creates the branch at HEAD without checking it out', async () => {
    const r = await createBranch(runGit, repo, 'feature/SHOP-482-x');
    expect(r).toEqual({ name: 'feature/SHOP-482-x', created: true });
    expect(git(repo, 'rev-parse', 'feature/SHOP-482-x')).toBe(git(repo, 'rev-parse', 'HEAD'));
    expect(git(repo, 'branch', '--show-current')).toBe('main');
    expect(await branchExists(runGit, repo, 'feature/SHOP-482-x')).toBe(true);
  });

  it('links an existing branch instead of moving it', async () => {
    git(repo, 'branch', 'feature/old');
    const before = git(repo, 'rev-parse', 'feature/old');
    await fs.writeFile(path.join(repo, 'b.txt'), 'b\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'second');
    expect(await createBranch(runGit, repo, 'feature/old')).toEqual({ name: 'feature/old', created: false });
    expect(git(repo, 'rev-parse', 'feature/old')).toBe(before);
  });

  it("reports git's error, e.g. in a repo without commits", async () => {
    const empty = path.join(tmp, 'empty');
    execFileSync('git', ['init', '-q', empty], { windowsHide: true });
    await expect(createBranch(runGit, empty, 'feature/x')).rejects.toBeInstanceOf(GitCommandError);
    expect(await branchExists(runGit, repo, 'nope')).toBe(false);
  });
});
