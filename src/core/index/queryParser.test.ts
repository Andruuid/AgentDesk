import { describe, expect, it } from 'vitest';
import { matchesFilters, matchesText, type FilterTarget } from './filterMatch';
import { describeFilters, nextDay, parseQuery } from './queryParser';

describe('parseQuery (S-34 AC2)', () => {
  it('splits filters from text', () => {
    expect(parseQuery('project:shop label:backend rounding')).toEqual({
      text: 'rounding',
      filters: { projects: ['shop'], labels: ['backend'] },
    });
  });

  it('reads ISO dates and rejects invalid ones as text', () => {
    expect(parseQuery('before:2026-10-01 after:2026-09-01').filters).toEqual({
      before: '2026-10-01',
      after: '2026-09-01',
    });
    expect(parseQuery('before:2026-02-30')).toEqual({ text: 'before:2026-02-30', filters: {} });
    expect(parseQuery('after:yesterday')).toEqual({ text: 'after:yesterday', filters: {} });
  });

  it('turns a ticket key into a key filter', () => {
    expect(parseQuery('SHOP-482')).toEqual({ text: '', filters: { keys: ['SHOP-482'] } });
    expect(parseQuery('SHOP-482 discount')).toEqual({ text: 'discount', filters: { keys: ['SHOP-482'] } });
    // Lower case or no number: text.
    expect(parseQuery('shop-482 covid-x').text).toBe('shop-482 covid-x');
  });

  it('reads quoted values', () => {
    expect(parseQuery('phase:"In Review" tax')).toEqual({ text: 'tax', filters: { phases: ['in review'] } });
    expect(parseQuery('project:"Shop Back').filters).toEqual({ projects: ['shop back'] });
    expect(parseQuery('"exact phrase" x').text).toBe('exact phrase x');
  });

  it('keeps unknown filters as text', () => {
    expect(parseQuery('foo:bar rounding')).toEqual({ text: 'foo:bar rounding', filters: {} });
    expect(parseQuery('in:inbox').text).toBe('in:inbox');
    expect(parseQuery('http://example.com').text).toBe('http://example.com');
  });

  it('normalizes providers, in:archive, case and duplicates; drops empty known filters', () => {
    expect(parseQuery('provider:claude provider:Claude-Code provider:copilot in:ARCHIVE').filters).toEqual({
      providers: ['claude-code', 'copilot'],
      archivedOnly: true,
    });
    expect(parseQuery('PROJECT:Shop label: x')).toEqual({ text: 'x', filters: { projects: ['shop'] } });
  });

  it('describes the active filters', () => {
    expect(
      describeFilters(parseQuery('SHOP-1 project:shop phase:"In Review" in:archive before:2026-10-01').filters),
    ).toBe('SHOP-1 · project:shop · phase:"in review" · in:archive · before:2026-10-01');
    expect(nextDay('2026-12-31')).toBe('2027-01-01');
  });
});

describe('matchesFilters / matchesText', () => {
  const item: FilterTarget = {
    kind: 'item',
    projectSlug: 'shop-backend',
    projectName: 'Shop Backend',
    labels: ['Backend', 'api'],
    phase: 'In Review',
    key: 'SHOP-482',
    archived: false,
    updated: '2026-09-30T10:00:00.000Z',
  };
  const m = (q: string, t: FilterTarget = item) => matchesFilters(t, parseQuery(q).filters);

  it('applies each filter like the index does', () => {
    expect(m('project:shop label:backend')).toBe(true);
    expect(m('project:"shop b"')).toBe(true);
    expect(m('project:backend')).toBe(false);
    expect(m('label:backend label:ui')).toBe(false);
    expect(m('phase:review')).toBe(true);
    expect(m('SHOP-482')).toBe(true);
    expect(m('SHOP-1')).toBe(false);
    expect(m('in:archive')).toBe(false);
    expect(m('before:2026-10-01')).toBe(true);
    expect(m('before:2026-09-30')).toBe(false);
    expect(m('after:2026-09-29')).toBe(true);
    expect(m('after:2026-09-30')).toBe(false);
    expect(m('provider:copilot')).toBe(false);
    expect(m('provider:claude', { ...item, kind: 'session', provider: 'claude-code' })).toBe(true);
  });

  it('matches every word of the text somewhere', () => {
    expect(matchesText('check disc', ['Checkout discount codes', undefined])).toBe(true);
    expect(matchesText('check tax', ['Checkout discount codes'])).toBe(false);
    expect(matchesText('', [])).toBe(true);
  });
});
