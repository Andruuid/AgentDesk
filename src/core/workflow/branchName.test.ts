import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { BRANCH_NAME_MAX, branchNameProblem, suggestBranchName, transliterate } from './branchName';

function gitAccepts(name: string): boolean {
  try {
    execFileSync('git', ['check-ref-format', '--branch', name], { windowsHide: true, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

const TITLES = [
  'Checkout discount codes',
  'Größenänderung für Übersicht: Bäume & Öl!',
  'Fix "quotes" ~ ^ : ? * [ ] \\ .. @{ and/or .lock.',
  'Café résumé naïve',
  '   ---   ',
  'x'.repeat(200),
  'Ein sehr langer Titel mit vielen Wörtern, der weit über sechzig Zeichen hinausgeht',
];

describe('suggestBranchName', () => {
  it('builds feature/<KEY>-<slug> and feature/<slug>', () => {
    expect(suggestBranchName('SHOP-482', 'Checkout discount codes')).toBe('feature/SHOP-482-checkout-discount-codes');
    expect(suggestBranchName(undefined, 'Checkout discount codes')).toBe('feature/checkout-discount-codes');
    expect(suggestBranchName('SHOP-482', '!!!')).toBe('feature/SHOP-482');
    expect(suggestBranchName(undefined, '!!!')).toBe('');
  });

  it('transliterates umlauts', () => {
    expect(transliterate('Größe Übel ärger ß')).toBe('Groesse Uebel aerger ss');
    expect(suggestBranchName('SHOP-1', 'Größenänderung für Übersicht')).toBe(
      'feature/SHOP-1-groessenaenderung-fuer-uebersicht',
    );
  });

  it('keeps every suggestion ≤ 60 characters and valid for git check-ref-format --branch', () => {
    for (const key of ['SHOP-482', undefined, 'VERYLONGPROJECTKEYTHATGOESONANDON-123456789012345678901234567890']) {
      for (const title of TITLES) {
        const name = suggestBranchName(key, title);
        if (!name) continue;
        expect(name.length, name).toBeLessThanOrEqual(BRANCH_NAME_MAX);
        expect(name.endsWith('-'), name).toBe(false);
        expect(branchNameProblem(name), name).toBeUndefined();
        expect(gitAccepts(name), name).toBe(true);
      }
    }
  });
});

describe('branchNameProblem', () => {
  it('agrees with git on invalid names', () => {
    const invalid = [
      'a..b',
      'a b',
      'a~b',
      'a^b',
      'a:b',
      'a?b',
      'a*b',
      'a[b',
      'a\\b',
      'a/',
      '/a',
      'a//b',
      'a.',
      'a.lock',
      'a/b.lock/c',
      '.a',
      'a/.b',
      'a@{b',
      '-a',
    ];
    for (const name of invalid) {
      expect(branchNameProblem(name), name).toBeDefined();
      expect(gitAccepts(name), name).toBe(false);
    }
    for (const name of ['feature/SHOP-482-x', 'a.b', 'a@b', 'fix/ü-ok']) {
      expect(branchNameProblem(name), name).toBeUndefined();
      expect(gitAccepts(name), name).toBe(true);
    }
    expect(branchNameProblem('a'.repeat(61))).toMatch(/60/);
    // git --branch resolves these to the current branch; we refuse them as new names.
    expect(branchNameProblem('@')).toBeDefined();
    expect(branchNameProblem('HEAD')).toBeDefined();
  });
});
