import { describe, expect, it } from 'vitest';
import {
  buildSystemContext,
  DEFAULT_BUDGETS,
  itemContextSections,
  listBody,
  renderSections,
  truncate,
} from './systemContext';

describe('buildSystemContext', () => {
  it('contains title, key, phase, notes and the context file names (S-20 AC1)', () => {
    const ctx = buildSystemContext({
      projectName: 'Shop Backend',
      key: 'SHOP-482',
      title: 'Checkout discount codes',
      phase: 'Implementation',
      notes: 'Codes are case-insensitive.\r\nRound to cents.',
      contextFiles: ['spec.pdf', 'ticket.md'],
      contextDir: 'C:\\vault\\projects\\shop\\items\\SHOP-482\\context',
    });
    expect(ctx).toContain('Key: SHOP-482');
    expect(ctx).toContain('Title: Checkout discount codes');
    expect(ctx).toContain('Phase: Implementation');
    expect(ctx).toContain('Project: Shop Backend');
    expect(ctx).toContain('Codes are case-insensitive.\nRound to cents.');
    expect(ctx).toContain('- spec.pdf');
    expect(ctx).toContain('- ticket.md');
    expect(ctx).toContain('SHOP-482\\context');
    expect(ctx).not.toContain('\r');
  });

  it('truncates notes over the budget with a marker', () => {
    const notes = 'x'.repeat(DEFAULT_BUDGETS.notes + 500);
    const ctx = buildSystemContext({ title: 'T', notes });
    expect(ctx).toMatch(/\[… truncated: [\d,]+ more characters\]/);
    const notesSection = ctx.split('## Notes\n')[1]!;
    expect(notesSection.length).toBeLessThanOrEqual(DEFAULT_BUDGETS.notes);
  });

  it('leaves out empty notes and file lists', () => {
    const sections = itemContextSections({ title: 'T', notes: '  \n', contextFiles: [] });
    expect(sections.map((s) => s.id)).toEqual(['item']);
  });

  it('appends extra sections (S-13 pins, S-26 handoff) after the item sections', () => {
    const ctx = buildSystemContext({ title: 'T' }, [
      { id: 'handoff', heading: 'Handoff', body: 'Next: tests', budget: 100 },
    ]);
    expect(ctx.indexOf('## Handoff')).toBeGreaterThan(ctx.indexOf('## Work item'));
  });

  it('caps the whole context at the total budget', () => {
    const big = 'y'.repeat(5_000);
    const out = renderSections(
      [1, 2, 3].map((i) => ({ id: `s${i}`, heading: `S${i}`, body: big, budget: 5_000 })),
      6_000,
    );
    expect(out.length).toBeLessThanOrEqual(6_000);
    expect(out).toContain('truncated');
  });
});

describe('truncate / listBody', () => {
  it('keeps short text as is', () => {
    expect(truncate('abc', 10)).toEqual({ text: 'abc', truncated: false });
  });

  it('cuts long lists by whole entries', () => {
    const body = listBody(
      Array.from({ length: 100 }, (_, i) => `file-${i}.md`),
      120,
    );
    expect(body.length).toBeLessThanOrEqual(120);
    expect(body).toMatch(/\[… and \d+ more\]$/);
    expect(body.startsWith('- file-0.md')).toBe(true);
  });
});
