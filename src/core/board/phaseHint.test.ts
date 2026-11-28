import { describe, expect, it } from 'vitest';
import { defaultPhases, resolvePhases } from '../model/phases';
import type { LiveStatus } from '../session/liveStatus';
import { reviewHint, type HintSession, type PhaseHintInput } from './phaseHint';

const s = (id: string, updated: string, filesTouched: string[] = ['src/a.ts']): HintSession => ({
  id,
  updated,
  filesTouched,
});

function hint(over: Partial<PhaseHintInput> = {}, live: Record<string, LiveStatus> = {}) {
  return reviewHint({
    phases: defaultPhases(),
    phase: 'Implementing',
    phaseChangedAt: '2026-11-01T10:00:00Z',
    sessions: [s('a', '2026-11-01T09:00:00Z', []), s('b', '2026-11-01T11:00:00Z')],
    statusOf: (id) => live[id],
    ...over,
  });
}

describe('reviewHint', () => {
  it('suggests Validating when all sessions are idle and files were touched after the phase change', () => {
    expect(hint()?.name).toBe('Validating');
    expect(hint({ phase: 'implementing' })?.id).toBe('validating'); // hand-edited case
    expect(hint({ phase: 'Implementation' })?.id).toBe('validating'); // older name, via alias
  });

  it('with a custom setting that still uses the older names, suggests Review from Implementation', () => {
    expect(hint({ phases: resolvePhases(['New', 'Implementation', 'Review']).phases, phase: 'Implementation' })?.name).toBe(
      'Review',
    );
  });

  it('is absent while a session is running or needs input', () => {
    expect(hint({}, { a: 'running' })).toBeUndefined();
    expect(hint({}, { b: 'needs-input' })).toBeUndefined();
  });

  it('is absent outside Implementing', () => {
    expect(hint({ phase: 'Review' })).toBeUndefined();
    expect(hint({ phase: 'Validating' })).toBeUndefined();
    expect(hint({ phase: 'QA' })).toBeUndefined();
    expect(hint({ phase: undefined })).toBeUndefined();
  });

  it('needs a session with touched files updated after phaseChangedAt', () => {
    expect(hint({ sessions: [] })).toBeUndefined();
    expect(hint({ sessions: [s('a', '2026-11-01T11:00:00Z', [])] })).toBeUndefined();
    expect(hint({ sessions: [s('a', '2026-11-01T09:00:00Z')] })).toBeUndefined();
    expect(hint({ sessions: [s('a', 'garbage')] })).toBeUndefined();
  });

  it('counts any touched session when phaseChangedAt is missing or invalid', () => {
    expect(hint({ phaseChangedAt: undefined, sessions: [s('a', '2020-01-01T00:00:00Z')] })?.name).toBe('Validating');
    expect(hint({ phaseChangedAt: 'not a date', sessions: [s('a', 'x')] })?.name).toBe('Validating');
  });

  it('is absent when Implementing or Validating (or the older names) is not configured', () => {
    expect(hint({ phases: resolvePhases(['New', 'Implementation', 'Done']).phases })).toBeUndefined();
    expect(hint({ phases: resolvePhases(['New', 'Review']).phases, phase: 'New' })).toBeUndefined();
  });
});
