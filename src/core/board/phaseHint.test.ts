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
    phase: 'Implementation',
    phaseChangedAt: '2026-11-01T10:00:00Z',
    sessions: [s('a', '2026-11-01T09:00:00Z', []), s('b', '2026-11-01T11:00:00Z')],
    statusOf: (id) => live[id],
    ...over,
  });
}

describe('reviewHint', () => {
  it('suggests Review when all sessions are idle and files were touched after the phase change', () => {
    expect(hint()?.name).toBe('Review');
    expect(hint({ phase: 'implementation' })?.id).toBe('review'); // hand-edited case
  });

  it('is absent while a session is running or needs input', () => {
    expect(hint({}, { a: 'running' })).toBeUndefined();
    expect(hint({}, { b: 'needs-input' })).toBeUndefined();
  });

  it('is absent outside Implementation', () => {
    expect(hint({ phase: 'Review' })).toBeUndefined();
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
    expect(hint({ phaseChangedAt: undefined, sessions: [s('a', '2020-01-01T00:00:00Z')] })?.name).toBe('Review');
    expect(hint({ phaseChangedAt: 'not a date', sessions: [s('a', 'x')] })?.name).toBe('Review');
  });

  it('is absent when Implementation or Review is not configured', () => {
    expect(hint({ phases: resolvePhases(['New', 'Implementation', 'Done']).phases })).toBeUndefined();
    expect(hint({ phases: resolvePhases(['New', 'Review']).phases, phase: 'New' })).toBeUndefined();
  });
});
