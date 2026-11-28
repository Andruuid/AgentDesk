import { describe, expect, it } from 'vitest';
import {
  candidatePaths,
  checkClaudeCli,
  compareVersions,
  MIN_CLAUDE_VERSION,
  parseVersion,
  type ExecResult,
} from './availability';

const WIN = {
  platform: 'win32' as const,
  home: 'C:\\Users\\me',
  env: { PATH: 'C:\\bin;"C:\\Program Files\\x"', APPDATA: 'C:\\Users\\me\\AppData\\Roaming' },
};
const EXE = 'C:\\Users\\me\\.local\\bin\\claude.exe';

function fakeExec(answers: Record<string, ExecResult>) {
  const calls: string[] = [];
  const exec = async (file: string, args: readonly string[]) => {
    calls.push(`${file} ${args.join(' ')}`);
    return answers[args.join(' ')] ?? { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return { exec, calls };
}

const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });

describe('candidatePaths', () => {
  it('lists PATH entries first, then the common install paths (Windows: .exe only)', () => {
    expect(candidatePaths(WIN)).toEqual([
      'C:\\bin\\claude.exe',
      'C:\\Program Files\\x\\claude.exe',
      EXE,
      'C:\\Users\\me\\.claude\\local\\claude.exe',
      'C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe',
    ]);
  });

  it('uses ":" and no extension elsewhere', () => {
    const c = candidatePaths({ platform: 'linux', home: '/home/me', env: { PATH: '/usr/bin:/home/me/.local/bin' } });
    expect(c[0]).toBe('/usr/bin/claude');
    expect(c).toContain('/home/me/.claude/local/claude');
    expect(c.filter((f) => f === '/home/me/.local/bin/claude')).toHaveLength(1);
  });
});

describe('versions', () => {
  it('parses `claude --version` and compares numerically', () => {
    expect(parseVersion('2.1.273 (Claude Code)\n')).toBe('2.1.273');
    expect(compareVersions('2.1.273', MIN_CLAUDE_VERSION)).toBeGreaterThan(0);
    expect(compareVersions('2.1.99', '2.1.261')).toBeLessThan(0);
    expect(compareVersions('2.1.261', '2.1.261')).toBe(0);
  });
});

describe('checkClaudeCli', () => {
  const exists = (f: string) => f === EXE;

  it('is ok when found, recent enough and logged in', async () => {
    const { exec, calls } = fakeExec({
      '--version': ok('2.1.273 (Claude Code)'),
      'auth status --json': ok('{"loggedIn":true,"authMethod":"claude.ai","email":"x@example.invalid"}'),
    });
    const r = await checkClaudeCli({ ...WIN, exec, exists });
    expect(r).toEqual({ ok: true, executable: EXE, version: '2.1.273', authMethod: 'claude.ai' });
    expect(calls).toEqual([`${EXE} --version`, `${EXE} auth status --json`]);
  });

  it('says why when the CLI is missing', async () => {
    const { exec, calls } = fakeExec({});
    const r = await checkClaudeCli({ ...WIN, exec, exists: () => false });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/not found on PATH/);
    expect(calls).toEqual([]);
  });

  it('says why when the CLI is too old', async () => {
    const { exec, calls } = fakeExec({ '--version': ok('2.0.5 (Claude Code)') });
    const r = await checkClaudeCli({ ...WIN, exec, exists });
    expect(!r.ok && r.reason).toMatch(/2\.0\.5 .* older than 2\.1\.261.*claude update/);
    expect(calls).toHaveLength(1);
  });

  it('says why when not logged in (JSON or a failing command)', async () => {
    const out = fakeExec({
      '--version': ok('2.1.300'),
      'auth status --json': { code: 1, stdout: '{"loggedIn":false}', stderr: '' },
    });
    const r = await checkClaudeCli({ ...WIN, exec: out.exec, exists });
    expect(!r.ok && r.reason).toMatch(/not signed in \(not logged in\).*\/login/);
    const broken = fakeExec({
      '--version': ok('2.1.300'),
      'auth status --json': { code: null, stdout: '', stderr: '', error: 'timeout' },
    });
    const r2 = await checkClaudeCli({ ...WIN, exec: broken.exec, exists });
    expect(!r2.ok && r2.reason).toMatch(/not signed in \(timeout\)/);
  });

  it('says why when --version fails', async () => {
    const { exec } = fakeExec({ '--version': { code: null, stdout: '', stderr: '', error: 'spawn EACCES' } });
    const r = await checkClaudeCli({ ...WIN, exec, exists });
    expect(!r.ok && r.reason).toMatch(/--version` failed \(spawn EACCES\)/);
  });
});
