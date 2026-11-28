import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { VaultFingerprints, type FingerprintFs } from './vaultFingerprints';
import {
  checkContent,
  checkWrite,
  commandNamesVault,
  flagReason,
  isInVault,
  normalizedLines,
  windowHashes,
} from './vaultLeakDetector';

const ticket = Array.from(
  { length: 30 },
  (_, i) => `Line ${i + 1}: the customer asks that checkout keeps the basket when the session expires.`,
).join('\r\n');

/** An in-memory file system for VaultFingerprints. */
function memFs(files: Map<string, { text: string | Buffer; mtimeMs: number }>): FingerprintFs & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    readdir: async (dir) => [...files.keys()].filter((f) => path.dirname(f) === dir).map((f) => path.basename(f)),
    stat: async (f) => {
      const e = files.get(f);
      return e ? { size: Buffer.byteLength(e.text), mtimeMs: e.mtimeMs } : undefined;
    },
    readFile: async (f) => {
      reads.push(f);
      const e = files.get(f)!;
      return Buffer.isBuffer(e.text) ? e.text : Buffer.from(e.text, 'utf8');
    },
  };
}

const ctxDir = path.resolve('/vault/projects/p/items/i/context');
const otherDir = path.resolve('/vault/projects/p/items/j/context');

async function indexOf(files: Record<string, string>, dirs = [ctxDir]) {
  const map = new Map(Object.entries(files).map(([f, text]) => [f, { text, mtimeMs: 1 }]));
  const fp = new VaultFingerprints({ fs: memFs(map), yieldNow: async () => undefined });
  return fp.refresh(dirs);
}

describe('writes into the vault (AC1)', () => {
  it('flags a Windows path under the vault root, case and separator insensitive', () => {
    const o = { vaultRoot: 'C:\\AgentDeskVault', platform: 'win32' as const };
    expect(flagReason(checkWrite({ path: 'C:\\AgentDeskVault\\projects\\p\\notes.md' }, o))).toBe(
      'writes into the vault',
    );
    expect(isInVault('c:/agentdeskvault/x.md', 'C:\\AgentDeskVault\\', 'win32')).toBe(true);
    expect(isInVault('C:\\AgentDeskVault', 'C:\\AgentDeskVault', 'win32')).toBe(true);
    expect(isInVault('C:\\AgentDeskVault2\\x.md', 'C:\\AgentDeskVault', 'win32')).toBe(false);
    expect(isInVault('C:\\repo\\..\\AgentDeskVault\\x', 'C:\\AgentDeskVault', 'win32')).toBe(true);
    expect(checkWrite({ path: 'C:\\repo\\src\\a.ts' }, o)).toEqual([]);
  });

  it('is case-sensitive on Linux and ignores relative paths', () => {
    expect(isInVault('/home/u/AgentDeskVault/x', '/home/u/AgentDeskVault', 'linux')).toBe(true);
    expect(isInVault('/home/u/agentdeskvault/x', '/home/u/AgentDeskVault', 'linux')).toBe(false);
    expect(isInVault('AgentDeskVault/x', '/home/u/AgentDeskVault', 'linux')).toBe(false);
  });
});

describe('shell commands naming a vault path', () => {
  const root = 'C:\\AgentDeskVault';
  it.each([
    'cp C:\\AgentDeskVault\\projects\\p\\items\\i\\context\\ticket.md docs\\',
    'Copy-Item "c:/agentdeskvault/projects/x.md" .',
    'cat /c/AgentDeskVault/projects/x.md > a.md',
    'cp /mnt/c/AgentDeskVault/x .',
    'dir C:\\AgentDeskVault',
  ])('flags %s', (cmd) => {
    expect(commandNamesVault(cmd, root, 'win32')).toBe(true);
    expect(flagReason(checkWrite({ command: cmd }, { vaultRoot: root, platform: 'win32' }))).toBe('names a vault path');
  });

  it('does not flag other paths or a longer folder name', () => {
    expect(commandNamesVault('cp C:\\AgentDeskVault2\\x .', root, 'win32')).toBe(false);
    expect(commandNamesVault('npm test', root, 'win32')).toBe(false);
  });

  it('knows the ~ form of a vault under home', () => {
    expect(commandNamesVault('cp ~/AgentDeskVault/x .', '/home/u/AgentDeskVault', 'linux', '/home/u')).toBe(true);
  });
});

describe('content matching a context file', () => {
  it('flags content equal to a context file with other line endings (AC2)', async () => {
    const index = await indexOf({ [path.join(ctxDir, 'ticket.md')]: ticket + '\r\n' });
    const lf = ticket.replace(/\r\n/g, '\n');
    expect(checkContent(lf, index)).toEqual({ code: 'copiesVaultFile', reason: 'copies vault file ticket.md' });
    expect(checkContent(lf + '\n\n', index)?.reason).toBe('copies vault file ticket.md');
    expect(checkContent('\uFEFF' + lf, index)?.reason).toBe('copies vault file ticket.md');
    expect(checkContent('something else entirely, not from the vault', index)).toBeUndefined();
  });

  it('flags 10 consecutive identical lines inside other content (AC3)', async () => {
    const index = await indexOf({ [path.join(ctxDir, 'ticket.md')]: ticket });
    const lines = ticket.split('\r\n');
    const ten = ['# My doc', 'intro', '', ...lines.slice(5, 15).map((l) => `   ${l}  `), 'outro'].join('\n');
    expect(checkContent(ten, index)).toEqual({
      code: 'copiesVaultLines',
      reason: 'copies 10 lines of vault file ticket.md',
    });
    // Blank lines in between don't hide a copy.
    const spaced = lines.slice(0, 12).join('\n\n');
    expect(checkContent(spaced, index)?.reason).toBe('copies 12 lines of vault file ticket.md');
    // Nine lines are not enough.
    expect(checkContent(lines.slice(0, 9).join('\n'), index)).toBeUndefined();
  });

  it('ignores windows without substance and tiny files', async () => {
    const braces = Array.from({ length: 20 }, () => '}').join('\n');
    const index = await indexOf({ [path.join(ctxDir, 'a.txt')]: braces, [path.join(ctxDir, 'b.md')]: 'ok' });
    expect(index.whole.size).toBe(1);
    expect(windowHashes(braces).every((h) => h === undefined)).toBe(true);
    expect(checkContent(braces, index)?.code).toBe('copiesVaultFile');
    expect(checkContent('ok', index)).toBeUndefined();
  });

  it('normalizes lines (trim, collapse whitespace, drop blanks)', () => {
    expect(normalizedLines('  a   b \r\n\r\n\tc\n')).toEqual(['a b', 'c']);
  });
});

describe('VaultFingerprints', () => {
  it('fingerprints text files only, caches by mtime + size and drops removed files', async () => {
    const t = path.join(ctxDir, 'ticket.md');
    const files = new Map<string, { text: string | Buffer; mtimeMs: number }>([
      [t, { text: ticket, mtimeMs: 1 }],
      [path.join(ctxDir, 'spec.pdf'), { text: ticket, mtimeMs: 1 }],
      [path.join(ctxDir, 'bin.txt'), { text: Buffer.from([0x61, 0, 0x62]), mtimeMs: 1 }],
      [path.join(otherDir, 'other.md'), { text: ticket, mtimeMs: 1 }],
    ]);
    const fs = memFs(files);
    const fp = new VaultFingerprints({ fs, yieldNow: async () => undefined });
    let index = await fp.refresh([ctxDir, otherDir]);
    // Same text in two items: the first folder (the session's item) names it.
    expect(checkContent(ticket, index)?.reason).toBe('copies vault file ticket.md');
    expect(fs.reads.map((f) => path.basename(f)).sort()).toEqual(['bin.txt', 'other.md', 'ticket.md']);
    fs.reads.length = 0;
    await fp.refresh([ctxDir, otherDir]);
    expect(fs.reads).toEqual([]);
    files.set(t, { text: 'A different ticket text now, long enough.', mtimeMs: 2 });
    index = await fp.refresh([otherDir, ctxDir]);
    expect(fs.reads).toEqual([t]);
    expect(checkContent(ticket, index)?.reason).toBe('copies vault file other.md');
    files.delete(path.join(otherDir, 'other.md'));
    index = await fp.refresh([ctxDir, otherDir]);
    expect(checkContent(ticket, index)).toBeUndefined();
    expect(fp.size).toBe(2);
  });

  it('coalesces refreshes and current() waits for the running one', async () => {
    const files = new Map([[path.join(ctxDir, 'ticket.md'), { text: ticket, mtimeMs: 1 }]]);
    const fp = new VaultFingerprints({ fs: memFs(files), yieldNow: async () => undefined });
    const a = fp.refresh([ctxDir]);
    const b = fp.refresh([ctxDir]);
    const c = fp.refresh([ctxDir]);
    expect(b).toBe(c);
    const cur = await fp.current();
    await Promise.all([a, b]);
    expect(checkContent(ticket, cur)).toBeDefined();
  });
});
