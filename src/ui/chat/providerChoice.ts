// Provider switch (chat header). No vscode import.
//
// A new session can change its provider (Copilot / Claude Code) until its
// first message: the chat feature then starts a session on the other
// provider in the same place and hands the panel to it (`switchTo`). After
// the first message the switch is read-only, because a session never
// switches billing route (S-37). Reopened sessions get no switch.

import { billingForProvider } from '../../core/session/sessionFile';
import { AGENT_PROVIDERS, type AgentProviderId } from '../../core/settings/agentSettings';
import type { ProviderRegistry } from '../../providers/registry';
import type { HostToWebview, ProviderChoiceView } from '../../shared/protocol/chat';
import type { ChatModule, ModuleMessage } from './chatController';

export const PROVIDER_NAMES: Record<AgentProviderId, string> = { copilot: 'Copilot', 'claude-code': 'Claude Code' };

export const LOCKED_NOTICE =
  'A session keeps its provider after the first message. Use "AgentDesk: New Session with…" to start one on another provider.';

/** Every registered switchable provider with its billing route and whether it can start a session now. */
export async function providerChoices(registry: Pick<ProviderRegistry, 'pick' | 'get'>): Promise<ProviderChoiceView[]> {
  return Promise.all(
    AGENT_PROVIDERS.filter((id) => registry.get(id)).map(async (id): Promise<ProviderChoiceView> => {
      const picked = await registry.pick(id);
      const billing = billingForProvider(id);
      const reason = picked
        ? undefined
        : (registry.get(id)?.unavailableReason?.() ?? `${PROVIDER_NAMES[id]} is not available.`);
      return {
        id,
        label: PROVIDER_NAMES[id],
        ...(billing ? { billing } : {}),
        available: !!picked,
        ...(reason ? { reason } : {}),
      };
    }),
  );
}

export interface ProviderChoiceOptions {
  /** The session's provider id. */
  current: string;
  /** Loaded when the header first shows (availability checks run then). */
  choices(): Promise<ProviderChoiceView[]>;
  /**
   * Starts a session on `id` and hands the panel to it. `stillOpen()` is
   * false once a message was sent meanwhile: the switch must then give up.
   * Undefined = no switch (reopened session, test mode).
   */
  switchTo: ((id: AgentProviderId, stillOpen: () => boolean) => Promise<void>) | undefined;
  /** True when the session already has turns. */
  hasTurns(): boolean;
  view: { post(msg: HostToWebview): void; notice(level: 'info' | 'warning' | 'error', text: string): void };
}

export class ProviderChoiceModule implements ChatModule {
  private locked: boolean;
  private choices: ProviderChoiceView[] = [];
  private loaded: Promise<void> | undefined;
  private switching = false;
  private disposed = false;

  constructor(private readonly o: ProviderChoiceOptions) {
    this.locked = o.hasTurns();
  }

  /** Resolves once the choices are loaded (tests). */
  whenLoaded(): Promise<void> {
    return this.loaded ?? Promise.resolve();
  }

  onReady(): void {
    this.post();
    if (!this.o.switchTo || this.locked) return;
    this.loaded ??= this.o.choices().then(
      (c) => {
        this.choices = c;
      },
      () => undefined,
    );
    void this.loaded.then(() => this.post());
  }

  onUserMessage(): void {
    if (this.locked) return;
    this.locked = true;
    this.post();
  }

  onWebviewMessage(msg: ModuleMessage): void {
    if (msg.type === 'setProvider') void this.select(msg.provider);
  }

  dispose(): void {
    this.disposed = true;
  }

  /** Handles a `setProvider`; resolves when the switch finished or was refused. */
  async select(id: AgentProviderId): Promise<void> {
    const switchTo = this.o.switchTo;
    if (!switchTo || this.switching || id === this.o.current) return this.post();
    if (this.locked) {
      this.o.view.notice('info', LOCKED_NOTICE);
      return this.post();
    }
    await this.loaded;
    const choice = this.choices.find((c) => c.id === id);
    if (!choice?.available) {
      this.o.view.notice('warning', choice?.reason ?? `${PROVIDER_NAMES[id]} is not available.`);
      return this.post();
    }
    this.switching = true;
    try {
      await switchTo(id, () => !this.locked && !this.disposed);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.o.view.notice('error', `Could not switch to ${PROVIDER_NAMES[id]}: ${message}`);
    } finally {
      this.switching = false;
    }
    this.post();
  }

  private post(): void {
    if (this.disposed) return;
    this.o.view.post({
      type: 'providers',
      current: this.o.current,
      choices: this.o.switchTo ? this.choices : [],
      locked: this.locked || !this.o.switchTo,
    });
  }
}
