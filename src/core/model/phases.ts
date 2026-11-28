// Work item phases (S-06). No vscode import.
//
// Phases come from the `agentdesk.phases` setting, else DEFAULT_PHASES
// (vaultConfig.ts). The setting is a list of names ("Review") or objects
// ({ name, id?, color?, icon? }). If the value is not a non-empty list, or any
// entry is invalid or duplicated, the whole setting falls back to the defaults
// with a warning: a half-applied list would reorder the board unexpectedly.
//
// `item.md` stores the phase by name (`phase: Implementation`). Matching is
// case-insensitive against name and id, so hand edits like `phase: review`
// still match. A value that matches nothing ("QA") is kept as-is and shown
// with a warning; the picker still works and offers the configured phases.

import { DEFAULT_PHASES, type Phase } from '../vault/vaultConfig';
import { slugify } from '../vault/slug';

export type { Phase };

export interface ResolvedPhases {
  readonly phases: readonly Phase[];
  /** Why the setting was ignored; undefined when it was used (or not set). */
  readonly warning: string | undefined;
}

/** Copy of the default phases. */
export function defaultPhases(): Phase[] {
  return DEFAULT_PHASES.map((p) => ({ ...p }));
}

/** Resolves the raw `agentdesk.phases` setting value. Pure. */
export function resolvePhases(setting: unknown): ResolvedPhases {
  if (setting === undefined || setting === null || (Array.isArray(setting) && setting.length === 0)) {
    return { phases: defaultPhases(), warning: undefined };
  }
  if (!Array.isArray(setting)) {
    return { phases: defaultPhases(), warning: 'agentdesk.phases must be a list; using the default phases.' };
  }
  const phases: Phase[] = [];
  const seen = new Set<string>();
  for (const [i, raw] of setting.entries()) {
    const phase = toPhase(raw);
    if (!phase) {
      return {
        phases: defaultPhases(),
        warning: `agentdesk.phases entry ${i + 1} is invalid (${JSON.stringify(raw)}); using the default phases.`,
      };
    }
    for (const k of [phase.id.toLowerCase(), phase.name.toLowerCase()]) {
      if (seen.has(k)) {
        return {
          phases: defaultPhases(),
          warning: `agentdesk.phases has "${phase.name}" twice; using the default phases.`,
        };
      }
    }
    seen.add(phase.id.toLowerCase());
    seen.add(phase.name.toLowerCase());
    phases.push(phase);
  }
  return { phases, warning: undefined };
}

/** The configured phase `value` (an item's `phase`) refers to, or undefined for unknown/missing. */
export function findPhase(phases: readonly Phase[], value: string | undefined): Phase | undefined {
  const v = value?.trim().toLowerCase();
  if (!v) return undefined;
  return phases.find((p) => p.name.toLowerCase() === v) ?? phases.find((p) => p.id.toLowerCase() === v);
}

/** Index of `value` in `phases`, or -1. Board columns and sorting use it. */
export function phaseIndex(phases: readonly Phase[], value: string | undefined): number {
  const p = findPhase(phases, value);
  return p ? phases.indexOf(p) : -1;
}

/** Phase of a new work item: the first configured one. */
export function initialPhase(phases: readonly Phase[]): Phase {
  return phases[0] ?? defaultPhases()[0]!;
}

function toPhase(raw: unknown): Phase | undefined {
  if (typeof raw === 'string') return fromName(raw);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.name !== 'string') return undefined;
  const base = fromName(o.name, typeof o.id === 'string' ? o.id : undefined);
  if (!base) return undefined;
  for (const k of ['color', 'icon'] as const) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== 'string' || !o[k].trim()) return undefined;
    base[k] = o[k].trim();
  }
  return base;
}

function fromName(name: string, id?: string): Phase | undefined {
  const n = name.trim();
  if (!n || n.length > 40) return undefined;
  const pid = (id?.trim() || slugify(n)).toLowerCase();
  if (!pid) return undefined;
  const known = DEFAULT_PHASES.find((p) => p.id === pid || p.name.toLowerCase() === n.toLowerCase());
  return {
    id: pid,
    name: n,
    ...(known?.color ? { color: known.color } : {}),
    ...(known?.icon ? { icon: known.icon } : {}),
  };
}
