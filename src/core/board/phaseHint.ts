// "Move to Validating?" hint (S-11, build prompt 5.2). Pure, no vscode import.
//
// Shown on a card when:
// - the item is in the Implementing phase (matched like `findPhase`, by
//   name, id or alias), and a Validating phase is configured. With a custom
//   `agentdesk.phases` that still uses the older names, Implementation and
//   Review play these roles;
// - none of its sessions is live (`running` / `needs-input`);
// - some session touched files (`filesTouched` non-empty) and was `updated`
//   after the item's `phaseChangedAt`. Without a (valid) `phaseChangedAt`,
//   any session with touched files counts.
// The hint only suggests: the card moves when the user clicks it.

import { findAnyPhase, findPhase, type Phase } from '../model/phases';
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

/** Ids, names or aliases of the hint's source and target phase, first match wins. */
export const HINT_FROM_PHASES: readonly string[] = ['implementing', 'implementation'];
export const HINT_TO_PHASES: readonly string[] = ['validating', 'review'];

/** The phase to suggest (Validating), or undefined when no hint applies. */
export function reviewHint(input: PhaseHintInput): Phase | undefined {
  const { phases } = input;
  const from = findAnyPhase(phases, HINT_FROM_PHASES);
  const to = findAnyPhase(phases, HINT_TO_PHASES);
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
