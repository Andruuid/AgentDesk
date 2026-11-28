import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  contextPin,
  missingPins,
  parsePin,
  pinForPath,
  pinLabel,
  pinnedContextSections,
  pinnedContents,
  samePin,
  type PinBase,
} from './pins';
import { buildSystemContext, PIN_OMITTED_MARKER, pinnedSections } from './systemContext';

let tmp: string;
let base: PinBase;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-pins-'));
  const itemDir = path.join(tmp, 'vault', 'items', 'SHOP-482');
  const repo = path.join(tmp, 'src', 'shop-api');
  await fs.mkdir(path.join(itemDir, 'context'), { recursive: true });
  await fs.mkdir(path.join(repo, 'docs'), { recursive: true });
  await fs.writeFile(path.join(itemDir, 'context', 'ticket.md'), 'Ticket: discount codes\r\n');
  await fs.writeFile(path.join(repo, 'docs', 'pricing.md'), '# Pricing\nRound to cents.\n');
  base = { itemDir, repos: [repo, path.join(tmp, 'src', 'web')] };
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('pin format', () => {
  it('parses vault and repo pins and rejects escapes', () => {
    expect(parsePin('vault:context/ticket.md')).toEqual({ kind: 'vault', rel: 'context/ticket.md' });
    expect(parsePin('repo:shop-api/docs/pricing.md')).toEqual({
      kind: 'repo',
      repo: 'shop-api',
      rel: 'docs/pricing.md',
    });
    for (const bad of [
      'vault:item.md',
      'vault:context/../item.md',
      'repo:shop-api',
      'repo:x/../../etc',
      'docs/a.md',
      'repo:x/C:/a',
    ]) {
      expect(parsePin(bad)).toBeUndefined();
    }
    expect(pinLabel('repo:shop-api/docs/pricing.md')).toBe('shop-api/docs/pricing.md');
    expect(contextPin('ticket.md')).toBe('vault:context/ticket.md');
    expect(samePin('vault:context/A.md', 'vault:context\\a.md', 'win32')).toBe(true);
    expect(samePin('vault:context/A.md', 'vault:context/a.md', 'linux')).toBe(false);
  });

  it('maps a path to its pin: context first, then repos by folder name', () => {
    expect(pinForPath(path.join(base.itemDir, 'context', 'ticket.md'), base)).toBe('vault:context/ticket.md');
    expect(pinForPath(path.join(base.repos[0]!, 'docs', 'pricing.md'), base)).toBe('repo:shop-api/docs/pricing.md');
    expect(pinForPath(path.join(tmp, 'elsewhere.md'), base)).toBeUndefined();
    const wt = path.join(tmp, 'wt', 'SHOP-482');
    expect(pinForPath(path.join(wt, 'a.ts'), { ...base, worktree: wt })).toBe('repo:shop-api/a.ts');
  });

  it('resolves a repo pin in the worktree first, then the repo', async () => {
    const wt = path.join(tmp, 'wt');
    await fs.mkdir(path.join(wt, 'docs'), { recursive: true });
    await fs.writeFile(path.join(wt, 'docs', 'pricing.md'), 'branch version');
    const [c] = await pinnedContents(['repo:shop-api/docs/pricing.md'], { ...base, worktree: wt }, 1000);
    expect(c?.text).toBe('branch version');
    const [d] = await pinnedContents(
      ['repo:shop-api/docs/pricing.md'],
      { ...base, worktree: path.join(tmp, 'gone') },
      1000,
    );
    expect(d?.text).toContain('Round to cents.');
  });
});

describe('pinned files in the system context', () => {
  it('includes the contents of a pinned context file and repo file (S-13 AC3)', async () => {
    const sections = await pinnedContextSections(['vault:context/ticket.md', 'repo:shop-api/docs/pricing.md'], base);
    const ctx = buildSystemContext({ title: 'Checkout' }, sections);
    expect(ctx).toContain('## Pinned file: context/ticket.md');
    expect(ctx).toContain('Ticket: discount codes');
    expect(ctx).toContain('## Pinned file: shop-api/docs/pricing.md');
    expect(ctx).toContain('Round to cents.');
    expect(ctx).not.toContain('\r');
  });

  it('skips a deleted pin and reports it missing (S-13 AC4)', async () => {
    const pins = ['vault:context/gone.md', 'repo:other/x.md', 'repo:shop-api/docs/pricing.md'];
    const sections = await pinnedContextSections(pins, base);
    expect(sections.map((s) => s.heading)).toEqual(['Pinned file: shop-api/docs/pricing.md']);
    expect([...(await missingPins(pins, base))].sort()).toEqual(['repo:other/x.md', 'vault:context/gone.md']);
  });

  it('truncates later pins first with a marker when over budget (S-13 AC4)', () => {
    const pin = (label: string, n: number) => ({ label, file: label, text: label[0]!.repeat(n), cut: false });
    const sections = pinnedSections([pin('a.md', 600), pin('b.md', 600), pin('c.md', 600)], 1000);
    expect(sections[0]!.body).toContain('a'.repeat(600));
    expect(sections[1]!.body).toMatch(/\[… truncated: [\d,]+ more characters\]/);
    expect(sections[2]!.body).toBe(PIN_OMITTED_MARKER);
    expect(sections.reduce((n, s) => n + s.body.length, 0)).toBeLessThanOrEqual(1000);
  });

  it('reads only the start of a big file and names binary files instead of including them', async () => {
    await fs.writeFile(path.join(base.itemDir, 'context', 'big.txt'), 'x'.repeat(10_000));
    await fs.writeFile(path.join(base.itemDir, 'context', 'spec.pdf'), Buffer.from([0x25, 0x50, 0, 1]));
    const [big, pdf] = await pinnedContents(['vault:context/big.txt', 'vault:context/spec.pdf'], base, 100);
    expect(big?.text?.length).toBe(100);
    expect(big?.cut).toBe(true);
    expect(pdf?.text).toBeUndefined();
    const sections = pinnedSections([big!, pdf!], 1000);
    expect(sections[0]!.body).toContain('the rest of the file is not included');
    expect(sections[1]!.body).toContain('Binary file');
  });

  it('fences contents that contain backticks with a longer fence', () => {
    const [s] = pinnedSections([{ label: 'a.md', file: 'a.md', text: '```ts\nx\n```', cut: false }]);
    expect(s!.body.startsWith('````\n')).toBe(true);
    expect(s!.body.endsWith('\n````')).toBe(true);
  });
});
