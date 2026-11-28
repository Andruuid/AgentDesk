import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { branchExists, checkoutBranch, createBranch, currentBranch, GitCommandError, isDirty } from './branchOps';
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

describe('isDirty', () => {
  it('is false for a clean tree and true with changes or untracked files', async () => {
    expect(await isDirty(runGit, repo)).toBe(false);
    await fs.writeFile(path.join(repo, 'new.txt'), 'n\n');
    expect(await isDirty(runGit, repo)).toBe(true);
    await fs.rm(path.join(repo, 'new.txt'));
    await fs.writeFile(path.join(repo, 'a.txt'), 'changed\n');
    expect(await isDirty(runGit, repo)).toBe(true);
  });

  it('throws outside a repository', async () => {
    await expect(isDirty(runGit, tmp)).rejects.toBeInstanceOf(GitCommandError);
  });
});

describe('checkoutBranch', () => {
  it('checks out an existing branch; already on it is a no-op', async () => {
    git(repo, 'branch', 'feature/SHOP-482-x');
    await checkoutBranch(runGit, repo, 'feature/SHOP-482-x');
    expect(await currentBranch(runGit, repo)).toBe('feature/SHOP-482-x');
    await checkoutBranch(runGit, repo, 'feature/SHOP-482-x');
    expect(git(repo, 'branch', '--show-current')).toBe('feature/SHOP-482-x');
  });

  it('works when a file has the same name as the branch', async () => {
    git(repo, 'branch', 'a.txt');
    await checkoutBranch(runGit, repo, 'a.txt');
    expect(await currentBranch(runGit, repo)).toBe('a.txt');
  });

  it('carries non-conflicting changes over without stashing', async () => {
    git(repo, 'branch', 'feature/y');
    await fs.writeFile(path.join(repo, 'a.txt'), 'edited\n');
    await checkoutBranch(runGit, repo, 'feature/y');
    expect(await currentBranch(runGit, repo)).toBe('feature/y');
    expect(await fs.readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('edited\n');
    expect(git(repo, 'stash', 'list')).toBe('');
  });

  it("throws git's message when the checkout would overwrite changes", async () => {
    git(repo, 'checkout', '-q', '-b', 'feature/z');
    await fs.writeFile(path.join(repo, 'a.txt'), 'z\n');
    git(repo, 'commit', '-q', '-am', 'z');
    git(repo, 'checkout', '-q', 'main');
    await fs.writeFile(path.join(repo, 'a.txt'), 'local\n');
    const err = await checkoutBranch(runGit, repo, 'feature/z').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitCommandError);
    expect((err as Error).message).toMatch(/^Could not check out feature\/z: .*overwritten/);
    expect(await currentBranch(runGit, repo)).toBe('main');
    expect(await fs.readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('local\n');
  });

  it('throws for an unknown branch and refuses option-like names', async () => {
    await expect(checkoutBranch(runGit, repo, 'nope')).rejects.toBeInstanceOf(GitCommandError);
    await expect(checkoutBranch(runGit, repo, '-f')).rejects.toThrow(/not a valid branch name/);
  });
});
