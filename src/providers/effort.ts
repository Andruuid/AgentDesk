// Reasoning effort mapping shared by the providers and the chat header. No
// vscode import.

import { EFFORT_LEVELS, type EffortLevel } from './types';

const RANK: ReadonlyMap<string, number> = new Map(EFFORT_LEVELS.map((e, i) => [e, i]));

/**
 * The level of `supported` (a model's own effort names) to send for
 * `wanted`: the same one if offered, else the nearest by rank (ties go to
 * the lower one), so `xhigh` / `max` become the highest the model has.
 * Undefined when nothing is wanted or the model accepts no level we know.
 */
export function mapEffort(wanted: EffortLevel | undefined, supported: readonly string[]): string | undefined {
  if (!wanted) return undefined;
  if (supported.includes(wanted)) return wanted;
  const w = RANK.get(wanted)!;
  let best: string | undefined;
  let bestDist = Infinity;
  for (const s of supported) {
    const r = RANK.get(s);
    if (r === undefined) continue;
    const d = Math.abs(r - w);
    if (d < bestDist || (d === bestDist && r < RANK.get(best!)!)) {
      best = s;
      bestDist = d;
    }
  }
  return best;
}

export function isEffortLevel(v: unknown): v is EffortLevel {
  return typeof v === 'string' && RANK.has(v);
}
