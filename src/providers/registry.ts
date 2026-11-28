// Provider registry (S-18): resolves `agentdesk.defaultProvider` to a
// registered, available provider. No vscode import; the chat feature
// registers the providers and passes the setting in.
//
// Setting values: `copilot` (default) and `claude-code`. `echo` is accepted
// but not listed in package.json: it is the test double for Test mode / CI.
// Later slices register more providers (Copilot SDK S-35, Claude Code S-37).

import type { AgentProvider, ProviderId } from './types';

const PROVIDER_IDS: readonly ProviderId[] = ['copilot', 'claude-code', 'echo'];
/** Fallback order when the preferred provider is missing or unavailable. Echo is never a fallback. */
const FALLBACK: readonly ProviderId[] = ['copilot', 'claude-code'];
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
  private readonly providers = new Map<ProviderId, AgentProvider>();

  constructor(providers: readonly AgentProvider[] = []) {
    for (const p of providers) this.register(p);
  }

  register(provider: AgentProvider): void {
    this.providers.set(provider.id, provider);
  }

  get(id: ProviderId): AgentProvider | undefined {
    return this.providers.get(id);
  }

  /**
   * The preferred provider if registered and available, else the first
   * available fallback with a notice. If none is available the preferred one
   * (or Copilot) is still returned: sending then shows its readable error.
   */
  async resolve(setting: unknown): Promise<ResolvedProvider> {
    const preferredId = parseProviderSetting(setting);
    const preferred = this.providers.get(preferredId);
    if (preferred && (await safeAvailable(preferred))) return { provider: preferred };
    for (const id of FALLBACK) {
      const p = this.providers.get(id);
      if (!p || id === preferredId) continue;
      if (await safeAvailable(p)) {
        return { provider: p, notice: `${NAMES[preferredId]} is not available; using ${p.label}.` };
      }
    }
    const last = preferred ?? this.providers.get(DEFAULT_PROVIDER);
    if (!last) throw new Error(`No chat provider is registered for "${preferredId}".`);
    return preferred
      ? { provider: last }
      : { provider: last, notice: `${NAMES[preferredId]} is not available; using ${last.label}.` };
  }
}

async function safeAvailable(p: AgentProvider): Promise<boolean> {
  try {
    return await p.isAvailable();
  } catch {
    return false;
  }
}
