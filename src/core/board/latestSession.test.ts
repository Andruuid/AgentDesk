import { describe, expect, it } from 'vitest';
import type { SessionEntry } from '../vault/sessionRepo';
import { latestSession } from './latestSession';

const s = (id: string, updated: string, created = '2026-01-01T00:00:00Z', archived = false) =>
  ({ id, file: `${id}.md`, updated, created, archived }) as SessionEntry;

describe('latestSession', () => {
  it('picks the newest non-archived session by updated, else created', () => {
    expect(
      latestSession([
        s('old', '2026-11-01T00:00:00Z'),
        s('new', '2026-11-03T00:00:00Z'),
        s('arch', '2026-11-09T00:00:00Z', undefined, true),
        s('bad', 'garbage', '2026-11-02T00:00:00Z'),
      ])?.id,
    ).toBe('new');
    expect(latestSession([s('a', '', '2026-11-01T00:00:00Z'), s('b', '', '2026-11-05T00:00:00Z')])?.id).toBe('b');
  });

  it('is undefined without a usable session', () => {
    expect(latestSession([])).toBeUndefined();
    expect(latestSession([s('arch', '2026-11-09T00:00:00Z', undefined, true)])).toBeUndefined();
  });
});
