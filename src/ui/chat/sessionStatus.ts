// Session status (S-21): the chat module that runs the status machine of
// one live session and reports it to the window's status bus. The bus
// merges it with the other windows' sessions (StatusPublisher) for tree,
// badge, board and Today, and the notifications feature reads its local
// changes. Nothing here writes the vault: transient status stays in memory;
// only "Mark as Done" persists (`done`, through SessionPersistence).

import type { SessionDocument } from '../../core/session/sessionFile';
import type { StatusBus } from '../../core/session/statusBus';
import { isLiveStatus, type SessionState, StatusMachine } from '../../core/session/statusMachine';
import type { AgentEvent } from '../../providers/types';
import type { ChatModule } from './chatController';

export class SessionStatusModule implements ChatModule {
  private readonly machine: StatusMachine;

  constructor(
    private readonly doc: SessionDocument,
    private readonly bus: StatusBus,
    private readonly persist: { markDone(): Promise<void> },
    private readonly view: { notice(level: 'info' | 'warning' | 'error', text: string): void },
  ) {
    this.machine = new StatusMachine(doc.meta.status);
    this.report();
  }

  get status(): SessionState {
    return this.machine.status;
  }

  onEvent(e: AgentEvent): void {
    if (this.machine.apply(e)) this.report(e);
  }

  /** "Mark as Done": persisted as `status: done`. Refused while a turn runs. */
  async markDone(): Promise<void> {
    if (isLiveStatus(this.machine.status)) {
      throw new Error('the session is still running. Stop it or wait for the turn to end, then mark it as done.');
    }
    if (this.machine.status === 'done') return;
    await this.persist.markDone();
    this.machine.apply({ type: 'markDone' });
    this.report({ type: 'markDone' });
    this.view.notice('info', 'Marked as done.');
  }

  dispose(): void {
    this.bus.remove(this.doc.meta.id);
  }

  private report(cause?: Parameters<StatusBus['set']>[3]): void {
    const { meta } = this.doc;
    this.bus.set(meta.id, this.machine.status, { workItem: meta.workItem, title: meta.title }, cause);
  }
}
