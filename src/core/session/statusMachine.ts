// Session status machine (S-21). Pure: no fs, no vscode.
//
//   idle ──turnStart──▶ running ──permission──▶ needs-input
//     ▲                   │  ▲                     │
//     └──────done─────────┘  └─permissionResolved──┘
//   any ──error──▶ error      any ──markDone──▶ done      error/done ──turnStart──▶ running
//
// `running` and `needs-input` are transient: they are never written to the
// vault (performance rule 6) and a persisted one reads as `idle`
// (`persistedStatus`). `done` (Mark as Done) and `error` are persisted.

import type { AgentEvent } from '../../providers/types';
import type { LiveStatus } from './liveStatus';

export type SessionState = 'idle' | 'running' | 'needs-input' | 'error' | 'done';

/** What drives the machine: provider events plus the user's "Mark as Done". */
export type StatusInput = AgentEvent | { type: 'markDone' };

export function isLiveStatus(s: string | undefined): s is LiveStatus {
  return s === 'running' || s === 'needs-input';
}

/**
 * Status as read from a session file. A transient state that somehow got
 * written reads as `idle`; unknown values (newer versions) are kept.
 */
export function persistedStatus(raw: string | undefined): string {
  if (!raw || isLiveStatus(raw)) return 'idle';
  return raw;
}

/** Status for display from a persisted value: unknown values show as idle. */
export function toSessionState(raw: string | undefined): SessionState {
  return raw === 'error' || raw === 'done' ? raw : 'idle';
}

export class StatusMachine {
  private state: SessionState;
  /** Permission requests waiting for an answer. */
  private readonly pending = new Set<string>();

  constructor(initial: string | undefined = 'idle') {
    this.state = toSessionState(persistedStatus(initial));
  }

  get status(): SessionState {
    return this.state;
  }

  /** Applies one input; returns the new status when it changed, else undefined. */
  apply(input: StatusInput): SessionState | undefined {
    const next = this.next(input);
    if (next === this.state) return undefined;
    this.state = next;
    return next;
  }

  private next(input: StatusInput): SessionState {
    switch (input.type) {
      case 'turnStart':
        this.pending.clear();
        return 'running';
      case 'permission':
      case 'planApproval':
        this.pending.add(input.requestId);
        return 'needs-input';
      case 'permissionResolved':
      case 'planResolved':
        this.pending.delete(input.requestId);
        if (this.state !== 'needs-input') return this.state;
        return this.pending.size ? 'needs-input' : 'running';
      case 'done':
        this.pending.clear();
        return 'idle';
      case 'error':
        this.pending.clear();
        return 'error';
      case 'markDone':
        this.pending.clear();
        return 'done';
      default:
        return this.state;
    }
  }
}
