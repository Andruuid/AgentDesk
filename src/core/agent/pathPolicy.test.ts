import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hasDotDot, inside, PathPolicy } from './pathPolicy';

let tmp: string;
let repo: string;
let context: string;
let outside: string;

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-policy-')));
  repo = path.join(tmp, 'repo');
  context = path.join(tmp, 'vault', 'context');
  outside = path.join(tmp, 'secret');
  for (const d of [path.join(repo, 'src'), context, outside]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'checkout.ts'), 'export {}\n');
  await fs.writeFile(path.join(context, 'ticket.md'), '# T\n');
  await fs.writeFile(path.join(outside, 'key.txt'), 'secret');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const policy = (): PathPolicy => new PathPolicy({ readRoots: [repo, context], writeRoots: [repo] });

describe('PathPolicy', () => {
  it('allows relative and absolute paths inside the roots', async () => {
    const p = policy();
    expect(await p.resolve('src/checkout.ts')).toMatchObject({ ok: true, relative: 'src/checkout.ts', exists: true });
    expect(await p.resolve(path.join(context, 'ticket.md'))).toMatchObject({ ok: true, relative: 'ticket.md' });
    expect(await p.resolve('.')).toMatchObject({ ok: true, relative: '' });
  });

  it('denies paths outside the roots and any ".." segment', async () => {
    const p = policy();
    const out = await p.resolve(path.join(outside, 'key.txt'));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.reason).toMatch(/^denied/);
    expect((await p.resolve('../secret/key.txt')).ok).toBe(false);
    expect((await p.resolve('src/../src/checkout.ts')).ok).toBe(false);
    expect((await p.resolve('')).ok).toBe(false);
  });

  it('denies a junction / symlink that escapes the roots', async () => {
    const link = path.join(repo, 'escape');
    await fs.symlink(outside, link, 'junction');
    const r = await policy().resolve('escape/key.txt');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('outside');
  });

  it('allows writes only under cwd, also for files that do not exist yet', async () => {
    const p = policy();
    expect(await p.resolve('src/new/file.ts', 'write')).toMatchObject({
      ok: true,
      exists: false,
      relative: 'src/new/file.ts',
    });
    expect((await p.resolve(path.join(context, 'ticket.md'), 'write')).ok).toBe(false);
  });

  it.runIf(process.platform === 'win32')('is case- and separator-insensitive on Windows', async () => {
    const r = await policy().resolve(path.join(repo.toUpperCase(), 'SRC/checkout.ts').replace(/\\/g, '/'));
    expect(r.ok).toBe(true);
  });
});

describe('path helpers', () => {
  it('inside() compares case-insensitively on win32 and keeps the original case', () => {
    expect(inside('C:\\Repo\\Src\\A.ts', 'c:/repo', 'win32')).toBe('Src/A.ts');
    expect(inside('C:\\Repo2\\a', 'C:\\Repo', 'win32')).toBeUndefined();
    expect(inside('C:\\Repo', 'C:\\Repo\\', 'win32')).toBe('');
  });

  it('hasDotDot() finds ".." with either separator only as a whole segment', () => {
    expect(hasDotDot('a\\..\\b')).toBe(true);
    expect(hasDotDot('../b')).toBe(true);
    expect(hasDotDot('a..b/c')).toBe(false);
  });
});
