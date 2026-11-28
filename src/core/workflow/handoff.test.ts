import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Turn } from '../session/sessionFile';
import { WriteLock } from '../vault/writeLock';
import {
  HANDOFF_FILE,
  HANDOFF_PREV_FILE,
  hasExchange,
  parseHandoff,
  parseSections,
  renderHandoff,
  SUMMARY_MAX,
  summaryText,
  transcriptForSummary,
  wrapUpPrompt,
  writeHandoff,
} from './handoff';

let dir: string;
let writeLock: WriteLock;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-handoff-'));
  writeLock = new WriteLock();
  writeLock.unlock();
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const ANSWER =
  '## Done\n- Fixed rounding in checkout.ts\n\n## Open questions\n- Cap per order?\n\n## Next steps\n- Add tests\n';

describe('parseSections', () => {
  it('reads the three sections', () => {
    expect(parseSections(ANSWER)).toEqual({
      done: '- Fixed rounding in checkout.ts',
      openQuestions: '- Cap per order?',
      nextSteps: '- Add tests',
    });
  });

  it('tolerates CRLF, other levels and names, bold headings, order and a wrapping fence', () => {
    const raw = '```markdown\r\n### Next Steps:\r\n- b\r\n**What was done**\r\n- a\r\n# Questions\r\n- q\r\n```';
    expect(parseSections(raw)).toEqual({ done: '- a', openQuestions: '- q', nextSteps: '- b' });
  });

  it('keeps headings inside code fences as text', () => {
    const s = parseSections('## Done\n```md\n## Next steps\n```\n');
    expect(s?.done).toBe('```md\n## Next steps\n```');
    expect(s?.nextSteps).toBe('');
  });

  it('puts text without known headings under Done; empty answers give undefined', () => {
    expect(parseSections('Fixed it.')).toEqual({ done: 'Fixed it.', openQuestions: '', nextSteps: '' });
    expect(parseSections('  \n')).toBeUndefined();
    expect(parseSections('## Done\n\n## Next steps\n')).toBeUndefined();
  });
});

describe('summaryText', () => {
  it('renders all three sections, "- None" for empty ones, capped', () => {
    const s = summaryText({ done: '- a', openQuestions: '', nextSteps: '- b' });
    expect(s).toBe('## Done\n\n- a\n\n## Open questions\n\n- None\n\n## Next steps\n\n- b');
    expect(summaryText({ done: 'x'.repeat(10_000), openQuestions: '', nextSteps: '' }).length).toBeLessThanOrEqual(
      SUMMARY_MAX,
    );
  });
});

describe('transcriptForSummary', () => {
  const turns: Turn[] = [
    { kind: 'user', text: 'Please fix the rounding' },
    {
      kind: 'tool',
      callId: 'c',
      tool: 'read',
      toolKind: 'read',
      title: 'Read checkout.ts',
      ok: true,
      output: 'SECRET OUTPUT',
    },
    { kind: 'fileEdit', path: 'src/checkout.ts', op: 'edit', diff: '@@' },
    { kind: 'assistant', text: 'Done, rounding fixed.' },
  ];

  it('keeps messages and tool titles, never tool output', () => {
    const t = transcriptForSummary(turns);
    expect(t).toContain('User: Please fix the rounding');
    expect(t).toContain('[tool read: Read checkout.ts]');
    expect(t).toContain('[edit file: src/checkout.ts]');
    expect(t).toContain('Assistant: Done, rounding fixed.');
    expect(t).not.toContain('SECRET OUTPUT');
    expect(hasExchange(turns)).toBe(true);
    expect(hasExchange([turns[0]!])).toBe(false);
  });

  it('cuts to the budget, keeping the start and the end', () => {
    const many: Turn[] = [];
    for (let i = 0; i < 200; i++) many.push({ kind: 'user', text: `question ${i} ${'x'.repeat(200)}` });
    const t = transcriptForSummary(many, 5_000);
    expect(t.length).toBeLessThanOrEqual(5_000);
    expect(t).toContain('question 0 ');
    expect(t).toContain('question 199 ');
    expect(t).toMatch(/characters of the middle left out/);
  });

  it('the prompt names the three sections and carries the transcript', () => {
    const p = wrapUpPrompt({ transcript: 'User: hi', sessionTitle: 'Rounding', itemTitle: 'Checkout' });
    for (const s of ['## Done', '## Open questions', '## Next steps', 'User: hi', 'Work item: Checkout']) {
      expect(p).toContain(s);
    }
  });
});

describe('handoff.md', () => {
  const source = {
    sessionId: 's-1',
    sessionTitle: 'Fix [rounding]',
    created: '2026-11-28T10:02:00.000Z',
  };

  it('renders front-matter with the session link and the 3 sections; the reader gets them back (AC1)', () => {
    const file = path.join(dir, 'sessions', '2026-11-28-0915-fix rounding.md');
    const text = renderHandoff(dir, { ...source, sessionFile: file }, parseSections(ANSWER)!);
    expect(text).toContain('sessionFile: sessions/2026-11-28-0915-fix rounding.md');
    expect(text).toContain('From [Fix \\[rounding\\]](sessions/2026-11-28-0915-fix%20rounding.md), 2026-11-28 10:02');
    for (const h of ['## Done', '## Open questions', '## Next steps']) expect(text).toContain(h);
    const parsed = parseHandoff(text.replace(/\n/g, '\r\n'));
    expect(parsed).toMatchObject({
      session: 's-1',
      sessionTitle: 'Fix [rounding]',
      sessionFile: 'sessions/2026-11-28-0915-fix rounding.md',
      created: '2026-11-28T10:02:00.000Z',
      sections: { done: '- Fixed rounding in checkout.ts', nextSteps: '- Add tests' },
    });
  });

  it('reads a hand-written handoff without (or with broken) front-matter', () => {
    expect(parseHandoff('Next: write tests').sections?.done).toBe('Next: write tests');
    const broken = parseHandoff('---\nsession: [oops\n---\n## Next steps\n- x\n');
    expect(broken.session).toBeUndefined();
    expect(broken.sections?.nextSteps).toBe('- x');
  });

  it('keeps the previous version as handoff.prev.md, byte-for-byte (AC1)', async () => {
    await fs.writeFile(path.join(dir, HANDOFF_FILE), 'old\r\nnote');
    const r = await writeHandoff(dir, 'new', { writeLock });
    expect(r).toEqual({ file: path.join(dir, HANDOFF_FILE), kept: true });
    expect(await fs.readFile(path.join(dir, HANDOFF_FILE), 'utf8')).toBe('new');
    expect(await fs.readFile(path.join(dir, HANDOFF_PREV_FILE), 'utf8')).toBe('old\r\nnote');
    // The first handoff has nothing to keep.
    const other = await fs.mkdtemp(path.join(dir, 'x'));
    expect((await writeHandoff(other, 'first', { writeLock })).kept).toBe(false);
    expect(await fs.readdir(other)).toEqual([HANDOFF_FILE]);
  });

  it('a write-locked vault writes nothing (AC2)', async () => {
    await fs.writeFile(path.join(dir, HANDOFF_FILE), 'old');
    writeLock.lock('inside-work-tree', 'inside a repo');
    await expect(writeHandoff(dir, 'new', { writeLock })).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual([HANDOFF_FILE]);
    expect(await fs.readFile(path.join(dir, HANDOFF_FILE), 'utf8')).toBe('old');
  });
});
