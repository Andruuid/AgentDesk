// Model choice (S-20). No vscode import.
//
// - `chooseModel`: the model a session starts with. Preferred = the
//   session's recorded `model` (resume) or the project's `defaultModel`
//   (new session), matched by id or family, case-insensitively. Not offered
//   → the provider's first model, with a notice.
// - `ModelChoiceModule`: the header's model picker. Picking a model calls
//   `session.setModel`; the next message uses it and the provider's
//   `session` event records it in the front-matter (`model`). "Make project
//   default" writes `defaultModel` to project.md.
// - Favourites (agentSettings.ts `favoriteModels`): posted with the models
//   (the picker shows them first); ★ toggles the current model.
// - `startPreference`: a new session's model, by precedence project
//   `defaultModel` > `agentdesk.defaultModels[provider]` > provider default.

import { type AgentProviderId, formatFavorite, parseFavorite } from '../../core/settings/agentSettings';
import type { AgentEvent, AgentSession, ModelInfo } from '../../providers/types';
import type { HostToWebview } from '../../shared/protocol/chat';
import type { ChatModule, ModuleMessage } from './chatController';

/** The listed model `wanted` names (id or family, case-insensitive). */
export function findModel(models: readonly ModelInfo[], wanted: string | undefined): ModelInfo | undefined {
  const w = wanted?.trim().toLowerCase();
  if (!w) return undefined;
  return models.find((m) => m.id.toLowerCase() === w) ?? models.find((m) => m.family?.toLowerCase() === w);
}

/**
 * `agentdesk.favoriteModels` (user value) with `<provider>:<model>` added,
 * or removed when it is there. Entries that don't parse are kept as they are.
 */
export function toggleFavoriteList(list: readonly unknown[], provider: AgentProviderId, model: string): unknown[] {
  const key = formatFavorite({ provider, model });
  const same = (x: unknown): boolean => {
    const f = parseFavorite(x);
    return !!f && formatFavorite(f) === key;
  };
  return list.some(same) ? list.filter((x) => !same(x)) : [...list, key];
}

export type PreferenceSource = 'project default' | 'default model' | 'session';

/** Which model a new session prefers: the project's `defaultModel`, else the user's default for the provider. */
export function startPreference(
  projectDefault: string | undefined,
  userDefault: string | undefined,
): { preferred: string | undefined; what: PreferenceSource } {
  if (projectDefault?.trim()) return { preferred: projectDefault, what: 'project default' };
  return { preferred: userDefault?.trim() || undefined, what: 'default model' };
}

export interface ModelChoice {
  /** Model id to start with; undefined = the provider's default. */
  model: string | undefined;
  notice?: string;
}

/**
 * The start model. With no list (provider can't list models) the preferred
 * one is passed through and the provider decides.
 */
export function chooseModel(
  models: readonly ModelInfo[],
  preferred: string | undefined,
  what: PreferenceSource,
): ModelChoice {
  if (!preferred?.trim()) return { model: models[0]?.id };
  if (!models.length) return { model: preferred.trim() };
  const found = findModel(models, preferred);
  if (found) return { model: found.id };
  const fallback = models[0]!;
  const whose =
    what === 'session'
      ? 'The model of this session'
      : what === 'default model'
        ? 'Your default model'
        : "The project's default model";
  return {
    model: fallback.id,
    notice: `${whose} "${preferred}" is not available; using ${fallback.label}.`,
  };
}

export interface ModelChoiceView {
  post(msg: HostToWebview): void;
  notice(level: 'info' | 'warning' | 'error', text: string): void;
}

export interface ModelChoiceOptions {
  models: readonly ModelInfo[];
  /** The model the session started with. */
  current: string | undefined;
  session: AgentSession;
  view: ModelChoiceView;
  /** The project's `defaultModel`, read on each use (the catalog keeps it live). */
  projectDefault(): string | undefined;
  /** Writes the project's `defaultModel`; undefined for Inbox sessions (no project). */
  writeProjectDefault: ((model: string) => Promise<void>) | undefined;
  /** Records the picked model in the session front-matter (saved at the next turn end). */
  recordModel(model: string): void;
  /** Favourite model ids of this provider, in the user's order (read on each post). */
  favorites?(): readonly string[];
  /** Adds `model` to the favourites, or removes it (user settings). */
  toggleFavorite?(model: string): Promise<void>;
}

export class ModelChoiceModule implements ChatModule {
  private current: string | undefined;
  /** Model picked in the header, until the provider confirms which one it used. */
  private requested: string | undefined;

  constructor(private readonly o: ModelChoiceOptions) {
    this.current = o.current;
  }

  onReady(): void {
    this.postModels();
  }

  onEvent(e: AgentEvent): void {
    if (e.type !== 'session' || !e.model) return;
    const requested = this.requested;
    this.requested = undefined;
    if (requested && requested !== e.model && findModel(this.o.models, e.model)?.id !== requested) {
      const label = this.label(requested);
      this.o.view.notice('warning', `${label} is not available; this message used ${this.label(e.model)}.`);
    }
    if (e.model !== this.current) {
      this.current = e.model;
      this.postModels();
    }
  }

  onWebviewMessage(msg: ModuleMessage): void {
    if (msg.type === 'setModel') this.pick(msg.model);
    else if (msg.type === 'setDefaultModel') void this.makeDefault(msg.model);
    else if (msg.type === 'toggleFavorite') void this.toggleFavorite(msg.model);
  }

  /** Re-posts the picker (e.g. the favourites changed in the settings). */
  refresh(): void {
    this.postModels();
  }

  private async toggleFavorite(model: string): Promise<void> {
    const toggle = this.o.toggleFavorite;
    if (!toggle) return;
    try {
      await toggle(model);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.o.view.notice('error', `The favourite models were not changed: ${message}`);
    }
    this.postModels();
  }

  private pick(model: string): void {
    if (model === this.current) return;
    if (!this.o.session.setModel) {
      this.o.view.notice('info', 'This provider cannot switch models during a session.');
      return this.postModels();
    }
    if (this.o.models.length && !findModel(this.o.models, model)) {
      this.o.view.notice('warning', `The model "${model}" is not offered by this provider.`);
      return this.postModels();
    }
    this.o.session.setModel(model);
    this.requested = model;
    this.current = model;
    this.o.recordModel(model);
    this.postModels();
  }

  private async makeDefault(model: string): Promise<void> {
    const write = this.o.writeProjectDefault;
    if (!write) return;
    try {
      await write(model);
      this.o.view.notice('info', `${this.label(model)} is now the project's default model for new sessions.`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.o.view.notice('error', `The project's default model was not changed: ${message}`);
    }
    this.postModels();
  }

  private label(id: string): string {
    return findModel(this.o.models, id)?.label ?? id;
  }

  private postModels(): void {
    const def = this.o.projectDefault();
    this.o.view.post({
      type: 'models',
      models: this.o.models.map((m) => ({ id: m.id, label: m.label })),
      ...(this.current ? { current: this.current } : {}),
      ...(def ? { projectDefault: findModel(this.o.models, def)?.id ?? def } : {}),
      canSetDefault: this.o.writeProjectDefault !== undefined && this.o.models.length > 0,
      ...(this.o.favorites ? { favorites: [...this.o.favorites()] } : {}),
    });
  }
}
