// Agent preferences shared by the settings page, the chat header and the
// providers: favourite models, a default model per provider and the default
// reasoning effort. Stored in VS Code *user* settings (ConfigurationTarget.Global),
// never in a workspace's .vscode/settings.json.
//
// Keys (contributed in package.json):
//   agentdesk.defaultProvider          'copilot' | 'claude-code'           (S-18)
//   agentdesk.defaultModels            { copilot?: string; 'claude-code'?: string }
//   agentdesk.favoriteModels           string[] of "<provider>:<modelId>", e.g. "claude-code:opus"
//   agentdesk.defaultReasoningEffort   'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
//   agentdesk.defaultMode              'default' | 'acceptEdits' | 'plan' | 'bypass' (chat mode picker)
//
// Precedence for a new session's model: project `defaultModel` (S-20) >
// agentdesk.defaultModels[provider] > the provider's own default.
// No `vscode` import: callers pass `get(key)` from the configuration.

export type AgentProviderId = 'copilot' | 'claude-code';
export const AGENT_PROVIDERS: readonly AgentProviderId[] = ['copilot', 'claude-code'];

/** 'default' = let the provider/model decide (no effort parameter sent). */
export type ReasoningEffort = 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export const REASONING_EFFORTS: readonly ReasoningEffort[] = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];

/** The chat's mode for new sessions (providers/modes.ts). */
export type DefaultMode = 'default' | 'acceptEdits' | 'plan' | 'bypass';
export const DEFAULT_MODES: readonly DefaultMode[] = ['default', 'acceptEdits', 'plan', 'bypass'];

export function isDefaultMode(v: unknown): v is DefaultMode {
  return typeof v === 'string' && (DEFAULT_MODES as readonly string[]).includes(v);
}

export interface FavoriteModel {
  readonly provider: AgentProviderId;
  readonly model: string;
}

export interface AgentSettings {
  readonly defaultProvider: AgentProviderId;
  readonly defaultModels: Readonly<Partial<Record<AgentProviderId, string>>>;
  readonly favoriteModels: readonly FavoriteModel[];
  readonly defaultReasoningEffort: ReasoningEffort;
  readonly defaultMode: DefaultMode;
}

export const SETTING_KEYS = {
  defaultProvider: 'defaultProvider',
  defaultModels: 'defaultModels',
  favoriteModels: 'favoriteModels',
  defaultReasoningEffort: 'defaultReasoningEffort',
  defaultMode: 'defaultMode',
} as const;

export function isProviderId(v: unknown): v is AgentProviderId {
  return v === 'copilot' || v === 'claude-code';
}

export function isReasoningEffort(v: unknown): v is ReasoningEffort {
  return typeof v === 'string' && (REASONING_EFFORTS as readonly string[]).includes(v);
}

/** "claude-code:opus" -> { provider, model }; the model id may itself contain ':'. */
export function parseFavorite(v: unknown): FavoriteModel | undefined {
  if (typeof v !== 'string') return undefined;
  const i = v.indexOf(':');
  if (i <= 0) return undefined;
  const provider = v.slice(0, i);
  const model = v.slice(i + 1).trim();
  return isProviderId(provider) && model ? { provider, model } : undefined;
}

export function formatFavorite(f: FavoriteModel): string {
  return `${f.provider}:${f.model}`;
}

/** Reads and sanitizes the settings; invalid values fall back to defaults, never throw. */
export function readAgentSettings(get: (key: string) => unknown): AgentSettings {
  const provider = get(SETTING_KEYS.defaultProvider);
  const models = get(SETTING_KEYS.defaultModels);
  const defaultModels: Partial<Record<AgentProviderId, string>> = {};
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    for (const id of AGENT_PROVIDERS) {
      const m = (models as Record<string, unknown>)[id];
      if (typeof m === 'string' && m.trim()) defaultModels[id] = m.trim();
    }
  }
  const favs = get(SETTING_KEYS.favoriteModels);
  const seen = new Set<string>();
  const favoriteModels: FavoriteModel[] = [];
  for (const raw of Array.isArray(favs) ? favs : []) {
    const f = parseFavorite(raw);
    if (!f || seen.has(formatFavorite(f))) continue;
    seen.add(formatFavorite(f));
    favoriteModels.push(f);
  }
  const effort = get(SETTING_KEYS.defaultReasoningEffort);
  const mode = get(SETTING_KEYS.defaultMode);
  return {
    defaultProvider: isProviderId(provider) ? provider : 'copilot',
    defaultModels,
    favoriteModels,
    defaultReasoningEffort: isReasoningEffort(effort) ? effort : 'default',
    defaultMode: isDefaultMode(mode) ? mode : 'default',
  };
}

/** Favourites of one provider, in the user's order. */
export function favoritesFor(s: AgentSettings, provider: AgentProviderId): string[] {
  return s.favoriteModels.filter((f) => f.provider === provider).map((f) => f.model);
}

/**
 * Orders a provider's model list for a picker: favourites first (user order),
 * then the rest in their original order. Favourites the provider doesn't offer
 * are dropped.
 */
export function orderModels<T extends { id: string }>(
  models: readonly T[],
  favorites: readonly string[],
): { favorites: T[]; others: T[] } {
  const byId = new Map(models.map((m) => [m.id, m]));
  const fav = favorites.map((id) => byId.get(id)).filter((m): m is T => !!m);
  const favIds = new Set(fav.map((m) => m.id));
  return { favorites: fav, others: models.filter((m) => !favIds.has(m.id)) };
}
