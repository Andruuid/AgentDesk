// "Move to Review?" hint (S-11, build prompt 5.2). Pure, no vscode import.
//
// Shown on a card when:
// - the item is in the Implementation phase (matched like `findPhase`, by
//   name or id), and a Review phase is configured;
// - none of its sessions is live (`running` / `needs-input`);
// - some session touched files (`filesTouched` non-empty) and was `updated`
//   after the item's `phaseChangedAt`. Without a (valid) `phaseChangedAt`,
//   any session with touched files counts.
// The hint only suggests: the card moves when the user clicks it.

import { findPhase, type Phase } from '../model/phases';
import type { LiveStatus } from '../session/liveStatus';

export interface HintSession {
  readonly id: string;
  readonly updated: string;
  readonly filesTouched: readonly string[];
}

export interface PhaseHintInput {
  readonly phases: readonly Phase[];
  /** The item's raw `phase`. */
  readonly phase: string | undefined;
  readonly phaseChangedAt: string | undefined;
  readonly sessions: readonly HintSession[];
  statusOf(sessionId: string): LiveStatus | undefined;
}

export const HINT_FROM_PHASE = 'implementation';
export const HINT_TO_PHASE = 'review';

/** The phase to suggest (Review), or undefined when no hint applies. */
export function reviewHint(input: PhaseHintInput): Phase | undefined {
  const { phases } = input;
  const from = findPhase(phases, HINT_FROM_PHASE);
  const to = findPhase(phases, HINT_TO_PHASE);
  if (!from || !to || from === to || findPhase(phases, input.phase) !== from) return undefined;
  if (input.sessions.some((s) => input.statusOf(s.id) !== undefined)) return undefined;
  const since = time(input.phaseChangedAt);
  const touched = input.sessions.some((s) => {
    if (s.filesTouched.length === 0) return false;
    if (since === undefined) return true;
    const updated = time(s.updated);
    return updated !== undefined && updated > since;
  });
  return touched ? to : undefined;
}

function time(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : t;
}
