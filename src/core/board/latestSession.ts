// The session a board card click opens. Pure, no vscode import.

import type { SessionEntry } from '../vault/sessionRepo';

/**
 * The item's most recent session: the newest by `updated` (else `created`)
 * among the non-archived ones; undefined when there is none (the board then
 * starts a new session). Unparseable times count as oldest.
 */
export function latestSession(sessions: readonly SessionEntry[]): SessionEntry | undefined {
  let best: SessionEntry | undefined;
  let bestTime = -Infinity;
  for (const s of sessions) {
    if (s.archived) continue;
    const t = time(s.updated) ?? time(s.created) ?? -Infinity;
    if (!best || t > bestTime) {
      best = s;
      bestTime = t;
    }
  }
  return best;
}

function time(iso: string): number | undefined {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : t;
}
