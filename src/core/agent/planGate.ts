// Plan approval (plan mode). Pure and provider-agnostic, like the
// PermissionBroker: a provider's "exit plan mode" callback (Claude
// `ExitPlanMode` through `canUseTool`, Copilot `onExitPlanModeRequest`)
// awaits `request(plan)`, which emits `planApproval`; the chat's plan card
// answers through `AgentSession.respondPlan` → `respond()`, which emits
// `planResolved` and resolves the promise. Stop and dispose answer pending
// requests with `keepPlanning`.

import type { AgentEvent, PlanDecision } from '../../providers/types';

export interface PlanAnswer {
  decision: PlanDecision;
  feedback?: string;
}

export class PlanGate {
  private readonly pending = new Map<string, (a: PlanAnswer) => void>();
  private next = 0;
  private disposed = false;

  constructor(
    private readonly o: {
      emit(e: AgentEvent): void;
      idPrefix?: string;
      /** Called before `planResolved` is emitted, e.g. to switch the session's mode. */
      onAnswer?(a: PlanAnswer): void;
    },
  ) {}

  get pendingIds(): string[] {
    return [...this.pending.keys()];
  }

  request(plan: string): Promise<PlanAnswer> {
    if (this.disposed) return Promise.resolve({ decision: 'keepPlanning' });
    const requestId = `${this.o.idPrefix ?? 'plan'}:plan${++this.next}`;
    return new Promise<PlanAnswer>((resolve) => {
      this.pending.set(requestId, resolve);
      this.o.emit({ type: 'planApproval', requestId, plan });
    });
  }

  /** Returns false for an unknown or already answered id. */
  respond(requestId: string, decision: PlanDecision, feedback?: string): boolean {
    const resolve = this.pending.get(requestId);
    if (!resolve) return false;
    this.pending.delete(requestId);
    const text = feedback?.trim();
    const answer: PlanAnswer = { decision, ...(text && decision === 'keepPlanning' ? { feedback: text } : {}) };
    this.o.onAnswer?.(answer);
    this.o.emit({ type: 'planResolved', requestId, ...answer });
    resolve(answer);
    return true;
  }

  cancelPending(): void {
    for (const id of [...this.pending.keys()]) this.respond(id, 'keepPlanning');
  }

  dispose(): void {
    this.cancelPending();
    this.disposed = true;
  }
}
