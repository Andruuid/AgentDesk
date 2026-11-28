// The Claude Code model list. No vscode import.
//
// - The list comes from the user's own `claude` CLI: `supportedModels()` on
//   a query whose prompt never yields, so no model call is made; then the
//   query is closed (it ends the CLI process). One probe per CLI
//   executable + version, in memory; started in the background by the
//   provider's availability check, so activation never waits for it. A
//   probe that fails or takes longer than PROBE_TIMEOUT_MS gives the static
//   CLAUDE_FALLBACK_MODELS (retried after FAILED_RETRY_MS).
// - CLI entries are labelled from its own data ("Opus (Opus 5)") and carry
//   its effort levels (`ModelInfo.efforts`).
// - KNOWN_CLAUDE_MODELS are always added by id unless a CLI entry already
//   resolves to them: an older CLI maps its aliases to older models but
//   passes an explicit id through to the API.

import type { ModelInfo } from '../types';

/** The model alias that means "Claude Code's default"; not passed to the SDK. */
export const DEFAULT_MODEL = 'default';

/**
 * The current Claude models, newest first. Update this list when Anthropic
 * releases new models (ids from the Claude API's models overview).
 */
export const KNOWN_CLAUDE_MODELS: readonly ModelInfo[] = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5', family: 'claude-opus-5-5' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', family: 'claude-sonnet-5-5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', family: 'claude-haiku-5-5' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2', family: 'claude-fable-5-2' },
];

/** Only when the CLI probe fails: Claude Code's aliases, then the known ids. */
export const CLAUDE_FALLBACK_MODELS: readonly ModelInfo[] = [
  { id: DEFAULT_MODEL, label: 'Default' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'opus', label: 'Opus' },
  { id: 'haiku', label: 'Haiku' },
  ...KNOWN_CLAUDE_MODELS,
];

export const PROBE_TIMEOUT_MS = 15_000;
const FAILED_RETRY_MS = 5 * 60_000;

/** One `supportedModels()` entry, as far as AgentDesk reads it (SDK `ModelInfo`). */
export interface CliModelEntry {
  value: string;
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: readonly string[];
}

export interface ClaudeModelList {
  models: ModelInfo[];
  /** The CLI's list was used (not the fallback). */
  fromCli: boolean;
  /** CLI version the list is for. */
  version: string;
  /** The CLI's aliases resolve to older models than KNOWN_CLAUDE_MODELS (an older CLI). */
  aliasesOutdated: boolean;
}

/** `claude-haiku-4-5-20251001[1m]` -> `claude-haiku-4-5`. */
export function baseModelId(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/, '')
    .replace(/-\d{8}$/, '');
}

/** `claude-opus-5-5` -> `claude-opus`. */
function familyStem(id: string): string {
  return baseModelId(id).replace(/-\d.*$/, '');
}

function isAlias(value: string): boolean {
  return !value.toLowerCase().startsWith('claude-');
}

/** "Opus" + "Opus 5 · Best for…" -> "Opus (Opus 5)"; "Default (recommended)" -> "Default (Sonnet 5)". */
function labelOf(e: CliModelEntry): string {
  const name = (e.displayName ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim() || e.value;
  const model = e.description?.split('·')[0]?.trim() || e.resolvedModel?.trim();
  const extras = [model, /\[1m\]$/i.test(e.value) ? '1M context' : undefined].filter(
    (x): x is string => !!x && x !== name,
  );
  return extras.length ? `${name} (${extras.join(', ')})` : name;
}

function effortsOf(e: CliModelEntry): readonly string[] | undefined {
  if (Array.isArray(e.supportedEffortLevels)) return [...e.supportedEffortLevels];
  return e.supportsEffort === true ? undefined : [];
}

/** CLI entries (default first) + the known ids none of them resolves to. */
export function mapCliModels(
  entries: readonly CliModelEntry[],
): Pick<ClaudeModelList, 'models' | 'aliasesOutdated'> {
  const valid = entries.filter((e) => typeof e?.value === 'string' && e.value.trim());
  const sorted = [
    ...valid.filter((e) => e.value === DEFAULT_MODEL),
    ...valid.filter((e) => e.value !== DEFAULT_MODEL),
  ];
  const seen = new Set<string>();
  const models: ModelInfo[] = [];
  const resolved = new Set<string>();
  for (const e of sorted) {
    if (seen.has(e.value)) continue;
    seen.add(e.value);
    const target = e.resolvedModel?.trim() || (isAlias(e.value) ? undefined : e.value);
    if (target) resolved.add(baseModelId(target));
    const efforts = effortsOf(e);
    models.push({
      id: e.value,
      label: labelOf(e),
      ...(target ? { family: baseModelId(target) } : {}),
      ...(efforts ? { efforts } : {}),
    });
  }
  const added = KNOWN_CLAUDE_MODELS.filter((k) => !resolved.has(baseModelId(k.id)) && !seen.has(k.id));
  const aliasStems = new Set(
    sorted.filter((e) => isAlias(e.value) && e.resolvedModel).map((e) => familyStem(e.resolvedModel!)),
  );
  return {
    models: [...models, ...added.map((m) => ({ ...m }))],
    aliasesOutdated: added.some((k) => aliasStems.has(familyStem(k.id))),
  };
}

export function fallbackModels(): ModelInfo[] {
  return CLAUDE_FALLBACK_MODELS.map((m) => ({ ...m }));
}

/** The settings page's hint for an older CLI. */
export function outdatedAliasHint(version: string): string {
  return `Your claude CLI ${version} maps its aliases to older models; run \`claude update\` for the newest aliases. The 5.5 models are listed by id and work with this version.`;
}

export interface ClaudeModelCatalogOptions {
  /** Runs `supportedModels()` against `executable`; must end the CLI process it starts. */
  probe(executable: string, timeoutMs: number): Promise<readonly CliModelEntry[]>;
  log?: { info(message: string): void; warn(message: string): void };
  now?: () => number;
  timeoutMs?: number;
}

/** One probe per CLI executable + version (in memory). */
export class ClaudeModelCatalog {
  private readonly cache = new Map<string, { at: number; failed?: boolean; value: Promise<ClaudeModelList> }>();
  private readonly now: () => number;

  constructor(private readonly o: ClaudeModelCatalogOptions) {
    this.now = o.now ?? Date.now;
  }

  /** The list for this CLI; probes once, never rejects. */
  get(executable: string, version: string): Promise<ClaudeModelList> {
    const key = `${executable.toLowerCase()}|${version}`;
    const hit = this.cache.get(key);
    if (hit && !(hit.failed && this.now() - hit.at >= FAILED_RETRY_MS)) return hit.value;
    const value = this.load(executable, version, key);
    this.cache.set(key, { at: this.now(), value });
    return value;
  }

  private async load(executable: string, version: string, key: string): Promise<ClaudeModelList> {
    const timeoutMs = this.o.timeoutMs ?? PROBE_TIMEOUT_MS;
    try {
      // The probe times out (and closes its query) itself; this is the backstop.
      const entries = await withTimeout(this.o.probe(executable, timeoutMs), timeoutMs + 2000);
      if (!Array.isArray(entries) || !entries.length) throw new Error('the CLI listed no models');
      const mapped = mapCliModels(entries);
      this.o.log?.info(
        `Claude Code CLI ${version} lists ${entries.length} models${mapped.aliasesOutdated ? ' (its aliases map to older models; the current ones are added by id)' : ''}.`,
      );
      return { ...mapped, fromCli: true, version };
    } catch (err) {
      this.o.log?.warn(
        `Claude Code: reading the model list from the CLI failed (${err instanceof Error ? err.message : String(err)}); using the built-in list.`,
      );
      // Probed again by the first `get` after FAILED_RETRY_MS.
      const entry = this.cache.get(key);
      if (entry) {
        entry.failed = true;
        entry.at = this.now();
      }
      return { models: fallbackModels(), fromCli: false, version, aliasesOutdated: false };
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no answer within ${Math.round(ms / 1000)} s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(t);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}
