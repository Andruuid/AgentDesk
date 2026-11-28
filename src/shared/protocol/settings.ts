// Settings page protocol: the typed crossing between the extension
// (src/ui/webviews/settingsPanel.ts) and the settings webview
// (webview-ui/src/settings). Own module, separate from chat/board/item. Both
// sides validate what they receive. No vscode import.
//
// The host pushes the whole SettingsView after `ready` and on every
// `agentdesk.*` configuration change; provider status and model lists come
// separately (they take a while). Every write is a typed message: the host
// writes it to the *user* settings (ConfigurationTarget.Global), never to a
// workspace, and the page updates from the configuration change event.

import { z } from 'zod';
import { AGENT_PROVIDERS, DEFAULT_MODES, REASONING_EFFORTS } from '../../core/settings/agentSettings';

export const providerIdSchema = z.enum(AGENT_PROVIDERS as unknown as ['copilot', 'claude-code']);
export type SettingsProviderId = z.infer<typeof providerIdSchema>;

export const effortSchema = z.enum(
  REASONING_EFFORTS as unknown as ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
);

/** `agentdesk.defaultMode`: the chat mode new sessions start in. */
export const modeSchema = z.enum(DEFAULT_MODES as unknown as ['default', 'acceptEdits', 'plan', 'bypass']);

const modelId = z.string().trim().min(1).max(200);
/** `<provider>:<modelId>`, as in `agentdesk.favoriteModels`. */
const favorite = z
  .string()
  .max(220)
  .regex(/^(copilot|claude-code):.+/);

export const PATH_KEYS = ['vaultPath', 'worktreeRoot'] as const;
export const pathKeySchema = z.enum(PATH_KEYS);
export type PathKey = z.infer<typeof pathKeySchema>;

export const TOGGLE_KEYS = ['notifications', 'allowRepoLocalContext'] as const;
export const toggleKeySchema = z.enum(TOGGLE_KEYS);
export type ToggleKey = z.infer<typeof toggleKeySchema>;

// ---- model -------------------------------------------------------------------

export const settingsPhaseSchema = z.strictObject({
  name: z.string(),
  color: z.string().optional(),
  icon: z.string().optional(),
});

export const settingsViewSchema = z.strictObject({
  defaultProvider: providerIdSchema,
  defaultModels: z.strictObject({ copilot: z.string().optional(), 'claude-code': z.string().optional() }),
  /** `agentdesk.favoriteModels`, sanitized, in the user's order. */
  favorites: z.array(favorite),
  effort: effortSchema,
  mode: modeSchema,
  /** Raw setting values; `*Effective` is what an empty value resolves to. */
  vaultPath: z.string(),
  vaultPathEffective: z.string(),
  worktreeRoot: z.string(),
  worktreeRootEffective: z.string(),
  notifications: z.boolean(),
  autoArchiveDays: z.number().int().nonnegative(),
  allowRepoLocalContext: z.boolean(),
  /** Resolved phases (read-only here); `phasesWarning` when the setting was ignored. */
  phases: z.array(settingsPhaseSchema),
  phasesWarning: z.string().optional(),
  /** Keys set in workspace or folder settings: those win over what this page writes. */
  overridden: z.array(z.string()),
});
export type SettingsView = z.infer<typeof settingsViewSchema>;

export const providerStatusSchema = z.strictObject({
  provider: providerIdSchema,
  state: z.enum(['checking', 'ok', 'fallback', 'unavailable']),
  /** One-line summary, e.g. "Copilot SDK signed in". */
  summary: z.string(),
  /** Longer detail (version, path, reason with the login command). */
  detail: z.string().optional(),
  /** "Billed: Copilot plan" / "Billed: Anthropic". */
  billing: z.string(),
});
export type ProviderStatus = z.infer<typeof providerStatusSchema>;

export const settingsModelSchema = z.strictObject({ id: z.string(), label: z.string() });
export type SettingsModel = z.infer<typeof settingsModelSchema>;

// ---- webview → extension ----------------------------------------------------

export const settingsWebviewToHostSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  /** Re-runs the provider's availability check and reloads its models. */
  z.strictObject({ type: z.literal('recheck'), provider: providerIdSchema }),
  z.strictObject({ type: z.literal('setDefaultProvider'), provider: providerIdSchema }),
  /** `model` absent = clear the provider's default. */
  z.strictObject({ type: z.literal('setDefaultModel'), provider: providerIdSchema, model: modelId.optional() }),
  /** The whole favourites list, in order. */
  z.strictObject({ type: z.literal('setFavorites'), favorites: z.array(favorite).max(200) }),
  z.strictObject({ type: z.literal('setEffort'), effort: effortSchema }),
  z.strictObject({ type: z.literal('setDefaultMode'), mode: modeSchema }),
  /** Empty value = back to the default folder. */
  z.strictObject({ type: z.literal('setPath'), key: pathKeySchema, value: z.string().max(1000) }),
  /** Folder picker; the host writes the chosen folder. */
  z.strictObject({ type: z.literal('browse'), key: pathKeySchema }),
  z.strictObject({ type: z.literal('setToggle'), key: toggleKeySchema, value: z.boolean() }),
  z.strictObject({ type: z.literal('setAutoArchiveDays'), days: z.number().int().min(0).max(36500) }),
  /** Opens VS Code's settings: the JSON file, or the UI filtered to `agentdesk.phases`. */
  z.strictObject({ type: z.literal('openSettingsJson') }),
]);
export type SettingsWebviewToHost = z.infer<typeof settingsWebviewToHostSchema>;

// ---- extension → webview ----------------------------------------------------

export const settingsHostToWebviewSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('settings'), settings: settingsViewSchema }),
  z.strictObject({ type: z.literal('providerStatus'), status: providerStatusSchema }),
  /** A provider's model list; `error` when listing failed (the list is then empty). */
  z.strictObject({
    type: z.literal('models'),
    provider: providerIdSchema,
    models: z.array(settingsModelSchema),
    error: z.string().optional(),
  }),
  /** A write failed (shown until the next successful change). */
  z.strictObject({ type: z.literal('error'), message: z.string() }),
]);
export type SettingsHostToWebview = z.infer<typeof settingsHostToWebviewSchema>;

// ---- guards ------------------------------------------------------------------

export type ParseResult<T> = { ok: true; message: T } | { ok: false; error: string };

function guard<T>(schema: z.ZodType<T>, raw: unknown): ParseResult<T> {
  const r = schema.safeParse(raw);
  return r.success ? { ok: true, message: r.data } : { ok: false, error: z.prettifyError(r.error) };
}

/** Validates a message from the settings webview. Never throws. */
export const parseSettingsWebviewMessage = (raw: unknown): ParseResult<SettingsWebviewToHost> =>
  guard(settingsWebviewToHostSchema, raw);

/** Validates a message from the extension, inside the settings webview. Never throws. */
export const parseSettingsHostMessage = (raw: unknown): ParseResult<SettingsHostToWebview> =>
  guard(settingsHostToWebviewSchema, raw);

// ---- favourites helpers (pure, used by the webview) -------------------------

/** Adds or removes `provider:model` (added at the end). */
export function toggleFavorite(favorites: readonly string[], provider: SettingsProviderId, model: string): string[] {
  const key = `${provider}:${model}`;
  return favorites.includes(key) ? favorites.filter((f) => f !== key) : [...favorites, key];
}

/**
 * Moves `provider:model` one place up (-1) or down (+1) among that provider's
 * favourites; other providers' entries keep their slots.
 */
export function moveFavorite(
  favorites: readonly string[],
  provider: SettingsProviderId,
  model: string,
  dir: -1 | 1,
): string[] {
  const key = `${provider}:${model}`;
  const prefix = `${provider}:`;
  const slots = favorites.map((f, i) => (f.startsWith(prefix) ? i : -1)).filter((i) => i >= 0);
  const at = slots.findIndex((i) => favorites[i] === key);
  const to = at + dir;
  if (at < 0 || to < 0 || to >= slots.length) return [...favorites];
  const out = [...favorites];
  const a = slots[at]!;
  const b = slots[to]!;
  [out[a], out[b]] = [out[b]!, out[a]!];
  return out;
}
