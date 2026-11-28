import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NEW_FILE } from '../session/snapshotStore';
import { runGit } from './gitExec';
import { headBaselineOf } from './headBaseline';

let tmp: string;
let repo: string;

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args], {
    cwd: repo,
    windowsHide: true,
  });
}

beforeAll(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-head-')));
  repo = path.join(tmp, 'repo');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', repo], { windowsHide: true });
  git('config', 'core.autocrlf', 'false');
  await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'committed\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
});

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('headBaselineOf', () => {
  it('returns the committed text of a file changed since HEAD', async () => {
    await fs.writeFile(path.join(repo, 'src', 'a.ts'), 'changed by the agent\n');
    expect(await headBaselineOf(path.join(repo, 'src', 'a.ts'), runGit)).toEqual({ text: 'committed\n' });
  });

  it('finds the file whatever the case of the path on Windows', async () => {
    if (process.platform !== 'win32') return;
    expect(await headBaselineOf(path.join(repo, 'SRC', 'A.TS'), runGit)).toEqual({
      text: 'committed\n',
    });
  });

  it('is "new" for a file not in HEAD', async () => {
    await fs.writeFile(path.join(repo, 'src', 'new.ts'), 'x');
    expect(await headBaselineOf(path.join(repo, 'src', 'new.ts'), runGit)).toBe(NEW_FILE);
  });

  it('is undefined outside a repo or in a missing folder', async () => {
    const outside = path.join(tmp, 'plain');
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'f.txt'), 'x');
    expect(await headBaselineOf(path.join(outside, 'f.txt'), runGit)).toBeUndefined();
    expect(await headBaselineOf(path.join(tmp, 'gone', 'f.txt'), runGit)).toBeUndefined();
  });
});
