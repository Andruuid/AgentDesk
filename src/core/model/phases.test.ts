import { describe, expect, it } from 'vitest';
import { DEFAULT_PHASES } from '../vault/vaultConfig';
import { findPhase, initialPhase, phaseIndex, resolvePhases } from './phases';

const names = (setting: unknown): string[] => resolvePhases(setting).phases.map((p) => p.name);
const DEFAULT_NAMES = DEFAULT_PHASES.map((p) => p.name);

describe('resolvePhases', () => {
  it('uses the defaults when the setting is unset or empty', () => {
    expect(names(undefined)).toEqual(DEFAULT_NAMES);
    expect(names([])).toEqual(DEFAULT_NAMES);
    expect(resolvePhases(undefined).warning).toBeUndefined();
    expect(DEFAULT_NAMES).toEqual(['Planning', 'Implementing', 'Validating', 'Complete']);
  });

  it('accepts names and objects, keeping known colors and icons (also of the older defaults), without aliases', () => {
    const r = resolvePhases([
      'Todo',
      { name: 'Validating' },
      'Bugfix',
      { name: 'Ship it', color: 'green', icon: 'rocket' },
    ]);
    expect(r.warning).toBeUndefined();
    expect(r.phases).toEqual([
      { id: 'todo', name: 'Todo' },
      { id: 'validating', name: 'Validating', color: 'orange', icon: 'eye' },
      { id: 'bugfix', name: 'Bugfix', color: 'red', icon: 'bug' },
      { id: 'ship-it', name: 'Ship it', color: 'green', icon: 'rocket' },
    ]);
    expect(findPhase(r.phases, 'Review')).toBeUndefined(); // aliases belong to the defaults only
  });

  it.each([
    ['not a list', 'New'],
    ['an empty name', ['New', '  ']],
    ['a number', ['New', 3]],
    ['an object without name', [{ color: 'red' }]],
    ['a bad color', [{ name: 'X', color: 4 }]],
    ['a duplicate', ['Review', 'review']],
    ['no letters', ['***']],
  ])('falls back to the defaults with a warning for %s', (_why, setting) => {
    const r = resolvePhases(setting);
    expect(r.phases.map((p) => p.name)).toEqual(DEFAULT_NAMES);
    expect(r.warning).toMatch(/default phases/);
  });
});

describe('findPhase', () => {
  const phases = resolvePhases(undefined).phases;

  it('matches name or id case-insensitively', () => {
    expect(findPhase(phases, 'Implementing')?.id).toBe('implementing');
    expect(findPhase(phases, ' validating ')?.name).toBe('Validating');
    expect(phaseIndex(phases, 'complete')).toBe(3);
  });

  it('puts the older default phase names in the matching new column', () => {
    const at = (v: string) => findPhase(phases, v)?.name;
    expect(['New', 'analysis'].map(at)).toEqual(['Planning', 'Planning']);
    expect(['Implementation', 'BUGFIX'].map(at)).toEqual(['Implementing', 'Implementing']);
    expect(at('Review')).toBe('Validating');
    expect(at('done')).toBe('Complete');
    expect(phaseIndex(phases, 'Review')).toBe(2);
  });

  it('returns undefined for an unknown phase such as a hand-edited "QA"', () => {
    expect(findPhase(phases, 'QA')).toBeUndefined();
    expect(findPhase(phases, undefined)).toBeUndefined();
    expect(phaseIndex(phases, 'QA')).toBe(-1);
  });

  it('a new item starts in the first phase', () => {
    expect(initialPhase(phases).name).toBe('Planning');
    expect(initialPhase(resolvePhases(['Inbox', 'Doing']).phases).name).toBe('Inbox');
  });
});
