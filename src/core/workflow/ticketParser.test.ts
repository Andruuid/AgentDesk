import { describe, expect, it } from 'vitest';
import { cleanTitle, parseTicket, TICKET_TITLE_MAX } from './ticketParser';

describe('parseTicket', () => {
  it('takes key and title from the first line', () => {
    expect(parseTicket('SHOP-482 Checkout discount codes\nAs a customer…')).toEqual({
      key: 'SHOP-482',
      title: 'Checkout discount codes',
      firstLine: 'SHOP-482 Checkout discount codes',
    });
  });

  it('strips separators after the key', () => {
    for (const line of [
      'SHOP-482 - Checkout discount codes',
      'SHOP-482: Checkout discount codes',
      'SHOP-482 | Checkout discount codes',
      '[SHOP-482] Checkout discount codes',
      'SHOP-482 – Checkout discount codes  |',
    ]) {
      expect(parseTicket(line).title, line).toBe('Checkout discount codes');
    }
  });

  it('prefers a key at the start of a line over one in running text', () => {
    const t = parseTicket('Blocked by CORE-7 and others\r\nSHOP-482 Checkout discount codes\r\n');
    expect(t.key).toBe('SHOP-482');
    expect(t.title).toBe('Checkout discount codes');
  });

  it('falls back to the first key anywhere; title then from the rest of its line', () => {
    expect(parseTicket('See ticket AB2-17 for details')).toMatchObject({ key: 'AB2-17', title: 'for details' });
    expect(parseTicket('Fix the build (SHOP-9)').key).toBe('SHOP-9');
  });

  it('has no title when only the key is on its line, and nothing without a key', () => {
    expect(parseTicket('\uFEFF\n  SHOP-482  \nDescription')).toMatchObject({ key: 'SHOP-482', title: undefined });
    expect(parseTicket('Checkout discount codes\nmore')).toEqual({
      key: undefined,
      title: undefined,
      firstLine: 'Checkout discount codes',
    });
    expect(parseTicket('')).toEqual({ key: undefined, title: undefined, firstLine: undefined });
  });

  it('ignores lower-case, single-letter or embedded keys', () => {
    expect(parseTicket('shop-482 x').key).toBeUndefined();
    expect(parseTicket('A-1 x').key).toBeUndefined();
    expect(parseTicket('xSHOP-482 x').key).toBeUndefined();
    expect(parseTicket('SHOP-482a x').key).toBeUndefined();
  });

  it('cuts very long titles at a word', () => {
    const t = cleanTitle(`${'word '.repeat(100)}`);
    expect(t.length).toBeLessThanOrEqual(TICKET_TITLE_MAX);
    expect(t.endsWith('word')).toBe(true);
  });
});
