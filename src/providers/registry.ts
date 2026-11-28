// Provider registry (S-18): resolves `agentdesk.defaultProvider` to a
// registered, available provider. No vscode import; the chat feature
// registers the providers and passes the setting in.
//
// Setting values: `copilot` (default) and `claude-code`. `echo` is accepted
// but not listed in package.json: it is the test double for Test mode / CI.
// S-37 registers Claude Code (`claude-code`, Anthropic billing).
//
// S-35: one id can have several implementations, tried in registration
// order: `copilot` is the Copilot SDK first, then vscode.lm as its
// fallback. The first available one runs; when a later one is picked, the
// notice says why the earlier one is not available (`unavailableReason`,
// e.g. the login command). Both record `provider: copilot`.

import type { AgentProvider, ProviderId } from './types';

const PROVIDER_IDS: readonly ProviderId[] = ['copilot', 'claude-code', 'echo'];
/**
 * Fallback order when the preferred provider is missing or unavailable. Echo
 * is never a fallback. S-37: neither is Claude Code: a fallback must never
 * move new sessions onto another bill (Anthropic) without the user choosing it.
 */
const FALLBACK: readonly ProviderId[] = ['copilot'];
const NAMES: Record<ProviderId, string> = { copilot: 'Copilot', 'claude-code': 'Claude Code', echo: 'Echo' };

export const DEFAULT_PROVIDER: ProviderId = 'copilot';

/** Reads the setting; anything unknown means the default. */
export function parseProviderSetting(raw: unknown): ProviderId {
  return typeof raw === 'string' && (PROVIDER_IDS as readonly string[]).includes(raw)
    ? (raw as ProviderId)
    : DEFAULT_PROVIDER;
}

export interface ResolvedProvider {
  provider: AgentProvider;
  /** Set when another provider than the preferred one was picked. */
  notice?: string;
}

export class ProviderRegistry {
  private readonly providers = new Map<ProviderId, AgentProvider[]>();

  constructor(providers: readonly AgentProvider[] = []) {
    for (const p of providers) this.register(p);
  }

  /** Adds `provider`; a second one with the same id is the first one's fallback. */
  register(provider: AgentProvider): void {
    const chain = this.providers.get(provider.id) ?? [];
    chain.push(provider);
    this.providers.set(provider.id, chain);
  }

  /** The first implementation of `id` (no availability check). */
  get(id: ProviderId): AgentProvider | undefined {
    return this.providers.get(id)?.[0];
  }

  /** Every registered implementation, for disposal. */
  all(): AgentProvider[] {
    return [...this.providers.values()].flat();
  }

  /**
   * The first available implementation of `id`, with a notice when it is
   * not the first one. Undefined when none is available.
   */
  async pick(id: ProviderId): Promise<ResolvedProvider | undefined> {
    const chain = this.providers.get(id) ?? [];
    const skipped: string[] = [];
    for (const p of chain) {
      if (await safeAvailable(p)) {
        return skipped.length ? { provider: p, notice: `${skipped.join(' ')} Using ${p.label}.` } : { provider: p };
      }
      skipped.push(p.unavailableReason?.() ?? `${p.label} is not available.`);
    }
    return undefined;
  }

  /**
   * The preferred provider if registered and available, else the first
   * available fallback with a notice. If none is available the preferred one
   * (or Copilot) is still returned: sending then shows its readable error.
   */
  async resolve(setting: unknown): Promise<ResolvedProvider> {
    const preferredId = parseProviderSetting(setting);
    const preferred = await this.pick(preferredId);
    if (preferred) return preferred;
    for (const id of FALLBACK) {
      if (id === preferredId || !this.providers.has(id)) continue;
      const p = await this.pick(id);
      if (p) {
        // S-37: say why (e.g. "the `claude` CLI is not signed in"), when the preferred one knows.
        const why = (this.providers.get(preferredId) ?? []).map((x) => x.unavailableReason?.()).find(Boolean);
        return {
          provider: p.provider,
          notice: why
            ? `${why} Using ${p.provider.label}.`
            : `${NAMES[preferredId]} is not available; using ${p.provider.label}.`,
        };
      }
    }
    const own = this.providers.get(preferredId);
    const last = own?.[own.length - 1] ?? this.lastOf(DEFAULT_PROVIDER);
    if (!last) throw new Error(`No chat provider is registered for "${preferredId}".`);
    return own
      ? { provider: last }
      : { provider: last, notice: `${NAMES[preferredId]} is not available; using ${last.label}.` };
  }

  /**
   * For reopening a saved session of `id`: the first available
   * implementation, else the last one (sending then shows its error).
   */
  async forSession(id: ProviderId): Promise<ResolvedProvider | undefined> {
    return (await this.pick(id)) ?? (this.lastOf(id) && { provider: this.lastOf(id)! });
  }

  private lastOf(id: ProviderId): AgentProvider | undefined {
    const chain = this.providers.get(id);
    return chain?.[chain.length - 1];
  }
}

async function safeAvailable(p: AgentProvider): Promise<boolean> {
  try {
    return await p.isAvailable();
  } catch {
    return false;
  }
}
