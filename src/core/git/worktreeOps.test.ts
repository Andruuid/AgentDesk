import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBranch, GitCommandError } from './branchOps';
import { runGit } from './gitExec';
import {
  addWorktree,
  checkWorktreeTarget,
  defaultWorktreeRoot,
  resolveWorktreeRoot,
  WorktreeError,
  worktreePath,
} from './worktreeOps';

let tmp: string;
let repo: string;
let vault: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args], {
    cwd,
    windowsHide: true,
    encoding: 'utf8',
  }).trim();
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-wt-')));
  repo = path.join(tmp, 'repo');
  vault = path.join(tmp, 'vault');
  await fs.mkdir(vault);
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { windowsHide: true });
  await fs.writeFile(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('worktree root and path', () => {
  it('defaults per platform and expands ~', () => {
    expect(defaultWorktreeRoot('win32')).toBe('C:\\AgentDeskWorktrees');
    expect(defaultWorktreeRoot('linux', '/home/u')).toBe('/home/u/AgentDeskWorktrees');
    expect(resolveWorktreeRoot('  ', 'win32')).toBe('C:\\AgentDeskWorktrees');
    expect(resolveWorktreeRoot('~/wt', 'linux', '/home/u')).toBe('/home/u/wt');
    expect(worktreePath('C:\\AgentDeskWorktrees', 'shop-backend', 'SHOP-482-checkout', 'win32')).toBe(
      'C:\\AgentDeskWorktrees\\shop-backend\\SHOP-482-checkout',
    );
  });

  it('refuses a target inside the vault, case- and separator-insensitive on Windows', () => {
    const check = { vaultRoot: 'C:\\AgentDeskVault', longPaths: false, platform: 'win32' as const };
    expect(() => checkWorktreeTarget('c:/agentdeskvault/wt/shop/X-1', check)).toThrow(WorktreeError);
    expect(() => checkWorktreeTarget('C:\\AGENTDESKVAULT', check)).toThrow(/inside the vault/);
    expect(() => checkWorktreeTarget('C:\\AgentDeskVault2\\shop\\X-1', check)).not.toThrow();
  });

  it('refuses a long Windows path unless core.longpaths is on', () => {
    const long = `C:\\${'d'.repeat(200)}\\shop\\X-1`;
    const check = { vaultRoot: 'C:\\AgentDeskVault', longPaths: false, platform: 'win32' as const };
    expect(() => checkWorktreeTarget(long, check)).toThrow(/core\.longpaths/);
    expect(() => checkWorktreeTarget(long, { ...check, longPaths: true })).not.toThrow();
    expect(() =>
      checkWorktreeTarget(`/${'d'.repeat(250)}`, { vaultRoot: '/v', longPaths: false, platform: 'linux' }),
    ).not.toThrow();
  });
});

describe('addWorktree', () => {
  it('creates the worktree on the branch, with parent folders', async () => {
    await createBranch(runGit, repo, 'feature/SHOP-482-x');
    const target = worktreePath(path.join(tmp, 'wt'), 'shop-backend', 'SHOP-482-x');
    await addWorktree(runGit, repo, target, 'feature/SHOP-482-x', { vaultRoot: vault });
    expect((await fs.readFile(path.join(target, 'a.txt'), 'utf8')).trim()).toBe('a');
    expect(git(target, 'branch', '--show-current')).toBe('feature/SHOP-482-x');
    expect(git(repo, 'branch', '--show-current')).toBe('main');
  });

  it('refuses a worktree inside the vault before running git', async () => {
    await createBranch(runGit, repo, 'b');
    const target = path.join(vault, 'wt', 'b');
    await expect(addWorktree(runGit, repo, target, 'b', { vaultRoot: vault })).rejects.toMatchObject({
      code: 'inside-vault',
    });
    await expect(fs.stat(path.join(vault, 'wt'))).rejects.toThrow();
  });

  it("shows git's error for a branch checked out elsewhere", async () => {
    await expect(
      addWorktree(runGit, repo, path.join(tmp, 'wt', 'main'), 'main', { vaultRoot: vault }),
    ).rejects.toBeInstanceOf(GitCommandError);
    await expect(addWorktree(runGit, repo, path.join(tmp, 'wt', 'main'), 'main', { vaultRoot: vault })).rejects.toThrow(
      /main/,
    );
  });
});
