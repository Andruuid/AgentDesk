import { describe, expect, it } from 'vitest';
import { cleanTitle, deriveTitle, sessionFileBase, titlePrompt } from './autoTitle';

const words = (s: string): number => s.split(/\s+/).length;

describe('auto-titles', () => {
  it('derives at most 6 words from the first user message', () => {
    expect(deriveTitle('please analyse the discount rules in checkout.ts and tell me what breaks')).toBe(
      'Please analyse the discount rules in',
    );
    expect(deriveTitle('```ts\nconst a = 1;\n```\n## Why does `a` fail?')).toBe('Why does a fail?'.replace(/\?$/, ''));
    expect(deriveTitle('see https://example.com/x [the doc](http://y)')).toBe('See the doc');
    expect(deriveTitle('   \n```\ncode only\n```')).toBe('New session');
  });

  it('cleans model answers', () => {
    expect(cleanTitle('"Analyse discount rules."')).toBe('Analyse discount rules');
    expect(cleanTitle('Title: **Fix the login redirect loop in the auth module now**')).toBe(
      'Fix the login redirect loop in',
    );
    expect(cleanTitle('\n\n  checkout bug\nmore text')).toBe('Checkout bug');
    expect(cleanTitle('...')).toBeUndefined();
    const t = cleanTitle('one two three four five six seven eight')!;
    expect(words(t)).toBe(6);
  });

  it('asks for the title with a cut-down exchange', () => {
    const p = titlePrompt('q'.repeat(5000), 'a');
    expect(p).toContain('at most 6 words');
    expect(p.length).toBeLessThan(2000);
  });

  it('names files <YYYY-MM-DD-HHmm>-<slug> in local time', () => {
    const d = new Date(2026, 10, 28, 9, 5);
    expect(sessionFileBase(d, 'Analyse discount rules')).toBe('2026-11-28-0905-analyse-discount-rules');
    expect(sessionFileBase(d, '???')).toBe('2026-11-28-0905-session');
    expect(sessionFileBase(d, 'Checkout discount rule analysis please now')).toBe(
      '2026-11-28-0905-checkout-discount-rule-analysis-please',
    );
  });
});
