import { describe, expect, it } from 'vitest';
import { newSessionMeta, serializeSessionFile, type Turn } from '../session/sessionFile';
import { sessionDocument, TITLE_TURN, type SessionRef } from './indexDocuments';

function sessionText(opts: { id: string; title: string; updated?: string; summary?: string; turns: Turn[] }): string {
  const meta = newSessionMeta({
    id: opts.id,
    provider: 'lm',
    title: opts.title,
    now: new Date('2026-11-01T10:00:00Z'),
  });
  if (opts.updated) meta.updated = opts.updated;
  if (opts.summary) meta.summary = opts.summary;
  return serializeSessionFile({ meta, turns: opts.turns });
}

const ref: SessionRef = {
  file: 'C:/v/inbox/sessions/a.md',
  id: 'cat-id',
  title: 'Catalog title',
  updated: '2026-01-01',
  archived: false,
};

describe('sessionDocument', () => {
  it('makes a title/summary row and one row per turn, tool output included', () => {
    const text = sessionText({
      id: 's1',
      title: 'Fix rounding',
      summary: 'Cents were off',
      turns: [
        { kind: 'user', text: 'Why is the total wrong?' },
        {
          kind: 'tool',
          callId: 'c1',
          tool: 'grep',
          toolKind: 'search',
          title: 'Search',
          ok: true,
          output: 'found halfeven in money.ts',
        },
        { kind: 'shell', callId: 'c2', command: 'npm test', output: 'all green' },
        { kind: 'assistant', text: 'Use banker rounding.' },
      ],
    });
    const doc = sessionDocument(ref, text);
    expect(doc.sessionId).toBe('s1');
    expect(doc.title).toBe('Fix rounding');
    expect(doc.rows[0]).toEqual({ turn: TITLE_TURN, kind: 'title', text: 'Fix rounding\nCents were off' });
    expect(doc.rows.map((r) => [r.turn, r.kind])).toEqual([
      [-1, 'title'],
      [0, 'user'],
      [1, 'tool'],
      [2, 'shell'],
      [3, 'assistant'],
    ]);
    expect(doc.rows[2]?.text).toContain('found halfeven in money.ts');
    expect(doc.rows[3]?.text).toBe('npm test\nall green');
  });

  it('falls back to the catalog entry when the front-matter is invalid', () => {
    const doc = sessionDocument(ref, 'no front-matter here');
    expect(doc).toMatchObject({ sessionId: 'cat-id', title: 'Catalog title', updated: '2026-01-01' });
    expect(doc.rows).toEqual([{ turn: TITLE_TURN, kind: 'title', text: 'Catalog title' }]);
  });
});
