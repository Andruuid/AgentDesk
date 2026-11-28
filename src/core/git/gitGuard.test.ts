import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VaultLockedError, WriteLock } from '../vault/writeLock';
import { GitNotFoundError, type GitExec } from './gitExec';
import { checkVaultPath, isSameOrUnder, nearestExistingDir, normalizeForCompare } from './gitGuard';

let tmp: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-guard-')));
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function gitInit(dir: string): void {
  execFileSync('git', ['init', '-q', dir], { windowsHide: true });
}

describe('checkVaultPath with real git', () => {
  it('blocks a vault inside a git work tree and names the repo root', async () => {
    const repo = path.join(tmp, 'repo');
    await fs.mkdir(path.join(repo, 'notes'), { recursive: true });
    gitInit(repo);
    const result = await checkVaultPath(path.join(repo, 'notes'));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('inside-work-tree');
    expect(normalizeForCompare(result.repoRoot ?? '')).toBe(normalizeForCompare(repo));
    expect(result.message).toContain(result.repoRoot);
  });

  it('allows a vault outside git', async () => {
    const vault = path.join(tmp, 'vault');
    await fs.mkdir(vault);
    // Guard against the temp dir itself being inside a repo on this machine.
    const outside = await checkVaultPath(tmp);
    if (!outside.ok) return;
    expect(await checkVaultPath(vault)).toEqual({ ok: true, checkedPath: vault });
  });

  it('tests the nearest existing ancestor when the vault folder does not exist', async () => {
    const repo = path.join(tmp, 'repo');
    await fs.mkdir(repo);
    gitInit(repo);
    const result = await checkVaultPath(path.join(repo, 'not', 'yet', 'there'));
    expect(result.ok).toBe(false);
    expect(result.checkedPath).toBe(repo);
    expect(await fs.stat(path.join(repo, 'not')).catch(() => undefined)).toBeUndefined();
  });
});

describe('project repo paths', () => {
  const noGit: GitExec = async () => ({ code: 128, stdout: '', stderr: 'fatal: not a git repository' });

  it('is case- and separator-insensitive on Windows', () => {
    expect(isSameOrUnder('c:\\Code\\shop-backend\\notes', 'C:\\code\\shop-backend', 'win32')).toBe(true);
    expect(isSameOrUnder('c:/Code/shop-backend/notes', 'C:\\code\\shop-backend\\', 'win32')).toBe(true);
    expect(isSameOrUnder('C:\\code\\shop-backend', 'c:/code/shop-backend/', 'win32')).toBe(true);
    expect(isSameOrUnder('C:\\code\\shop-backend-notes', 'C:\\code\\shop-backend', 'win32')).toBe(false);
    expect(isSameOrUnder('/Code/x', '/code', 'linux')).toBe(false);
    expect(isSameOrUnder('/code/x', '/code/', 'linux')).toBe(true);
  });

  it('blocks a vault under a project repo even when git sees no repo', async () => {
    const repo = path.join(tmp, 'Shop-Backend');
    const vault = path.join(repo, 'notes');
    const repoSpelledOtherwise = process.platform === 'win32' ? repo.toUpperCase().replace(/\\/g, '/') : repo;
    const result = await checkVaultPath(vault, { repoPaths: [repoSpelledOtherwise], exec: noGit });
    expect(result).toMatchObject({ ok: false, code: 'under-project-repo', repoRoot: repoSpelledOtherwise });
  });

  it('ignores empty repo entries', async () => {
    const result = await checkVaultPath(tmp, { repoPaths: ['', '  '], exec: noGit });
    expect(result.ok).toBe(true);
  });
});

describe('git failures fail closed', () => {
  it('locks with "git not found" when git is not on PATH', async () => {
    const exec: GitExec = async () => {
      throw new GitNotFoundError();
    };
    const result = await checkVaultPath(tmp, { exec });
    expect(result).toMatchObject({ ok: false, code: 'git-not-found' });
    if (!result.ok) expect(result.message).toMatch(/^git not found/);
  });

  it('locks on an unexpected git error such as dubious ownership', async () => {
    const exec: GitExec = async () => ({
      code: 128,
      stdout: '',
      stderr: "fatal: detected dubious ownership in repository at 'x'",
    });
    expect(await checkVaultPath(tmp, { exec })).toMatchObject({ ok: false, code: 'git-error' });
  });
});

describe('nearestExistingDir', () => {
  it('returns the path itself when it exists', async () => {
    expect(await nearestExistingDir(tmp)).toBe(tmp);
  });
});

describe('WriteLock', () => {
  it('starts locked, unlocks, re-locks and notifies on change only', () => {
    const lock = new WriteLock();
    const seen: boolean[] = [];
    lock.onDidChange((s) => seen.push(s.locked));
    expect(lock.state).toMatchObject({ locked: true, code: 'checking' });
    expect(() => lock.assertWritable()).toThrow(VaultLockedError);
    lock.unlock();
    lock.unlock();
    expect(lock.isWritable).toBe(true);
    expect(() => lock.assertWritable()).not.toThrow();
    lock.lock('git-not-found', 'git not found');
    expect(() => lock.assertWritable()).toThrow(/git not found/);
    expect(seen).toEqual([false, true]);
  });
});
