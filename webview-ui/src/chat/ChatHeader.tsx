// Chat header (S-20): a stripe in the project's color, project (emoji
// icon), item key/title and phase, the session title, provider and model,
// with a model picker when the provider lists models. Picking a model
// applies to the next message; "Make project default" writes the project's
// `defaultModel`. S-26: "Wrap Up" (summary into the session and the item's
// handoff.md), shown when the provider can summarize. S-37: a billing
// badge, "Billed: Anthropic" / "Billed: Copilot plan" ("(inferred)" for
// older sessions whose route was guessed from their provider).
// Provider switch (before the first message; then label + badge only),
// favourites first in the model picker with a ★ toggle, and the reasoning
// effort slider (default … max, applies from the next message).

import { useEffect, useState } from 'react';
import {
  type BillingView,
  type ChatHeaderInfo,
  EFFORT_CHOICES,
  type EffortChoice,
  type ModelOption,
} from '../../../src/shared/protocol/chat';
import type { EffortState, ModelsState, ProvidersState } from './chatReducer';

type ThemeKind = 'light' | 'dark' | 'highContrast' | 'highContrastLight';

/** VS Code's theme kind from the body classes it sets on webviews. */
export function themeKind(body: HTMLElement = document.body): ThemeKind {
  const c = body.classList;
  if (c.contains('vscode-high-contrast-light')) return 'highContrastLight';
  if (c.contains('vscode-high-contrast')) return 'highContrast';
  if (c.contains('vscode-light')) return 'light';
  return 'dark';
}

function useThemeKind(): ThemeKind {
  const [kind, setKind] = useState<ThemeKind>(() => themeKind());
  useEffect(() => {
    const observer = new MutationObserver(() => setKind(themeKind()));
    observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return kind;
}

export interface ChatHeaderProps {
  title?: string;
  providerLabel?: string;
  /** S-37; undefined = no badge (test provider). */
  billing?: BillingView;
  header: ChatHeaderInfo;
  models?: ModelsState;
  status: 'idle' | 'running' | 'error';
  readOnly: boolean;
  onPickModel(model: string): void;
  onMakeDefault(model: string): void;
  /** S-26; undefined = no Wrap Up button. */
  wrapUp?: { available: boolean; running: boolean };
  onWrapUp?(): void;
  /** Provider switch; undefined = label only. */
  providers?: ProvidersState;
  onPickProvider?(provider: 'copilot' | 'claude-code'): void;
  onToggleFavorite?(model: string): void;
  /** Effort slider; undefined = none. */
  effort?: EffortState;
  onPickEffort?(effort: EffortChoice): void;
}

const ROUTE_NAME = { copilot: 'Copilot plan', anthropic: 'Anthropic' } as const;

/** Favourites first (`Favourites` group), then the rest (`All models`); one flat list without favourites. */
function ModelOptions({ models }: { models: ModelsState }) {
  const fav = new Set(models.favorites ?? []);
  const option = (m: ModelOption) => (
    <option key={m.id} value={m.id}>
      {m.label}
      {m.id === models.projectDefault ? ' (project default)' : ''}
    </option>
  );
  const favorites = (models.favorites ?? [])
    .map((id) => models.options.find((m) => m.id === id))
    .filter((m): m is ModelOption => !!m);
  if (!favorites.length) return <>{models.options.map(option)}</>;
  return (
    <>
      <optgroup label="Favourites">{favorites.map(option)}</optgroup>
      <optgroup label="All models">{models.options.filter((m) => !fav.has(m.id)).map(option)}</optgroup>
    </>
  );
}

function EffortSlider({ effort, onPick }: { effort: EffortState; onPick?(e: EffortChoice): void }) {
  const index = Math.max(0, EFFORT_CHOICES.indexOf(effort.effort));
  const title = effort.available
    ? 'Reasoning effort: how much the model thinks. Applies from the next message.'
    : effort.reason;
  return (
    <>
      <label className="chat-effort" title={title}>
        <span className="chat-effort-label">Effort</span>
        <input
          type="range"
          min={0}
          max={EFFORT_CHOICES.length - 1}
          step={1}
          value={index}
          disabled={!effort.available}
          aria-label="Reasoning effort"
          aria-valuetext={effort.effort}
          onChange={(e) => {
            const next = EFFORT_CHOICES[Number(e.target.value)];
            if (next && next !== effort.effort) onPick?.(next);
          }}
        />
        <span className="chat-effort-value" data-testid="effort-value">
          {effort.effort}
        </span>
      </label>
      {effort.note && effort.available && (
        <span className="chat-effort-note" data-testid="effort-note">
          {effort.note}
        </span>
      )}
    </>
  );
}

export function billingText(b: BillingView): string {
  return `Billed: ${b.route === 'anthropic' ? 'Anthropic' : 'Copilot plan'}${b.inferred ? ' (inferred)' : ''}`;
}

function BillingBadge({ billing }: { billing: BillingView }) {
  const title =
    billing.route === 'anthropic'
      ? 'This session runs on Claude Code and is billed to your Anthropic account (claude.ai plan or API key).'
      : 'This session runs on GitHub Copilot and counts against your Copilot plan.';
  const inferred = billing.inferred ? ' Older session: the route was inferred from its provider.' : '';
  return (
    <span className={`chat-billing chat-billing-${billing.route}`} title={title + inferred} data-testid="billing-badge">
      {billingText(billing)}
    </span>
  );
}

export function ChatHeader(p: ChatHeaderProps) {
  const theme = useThemeKind();
  const { project, item, phase } = p.header;
  const stripe = project?.colors?.[theme];
  const models = p.models;
  const current = models?.current;
  const currentLabel = models?.options.find((m) => m.id === current)?.label ?? current;
  const showMakeDefault = !!models?.canSetDefault && !!current && !p.readOnly && models.projectDefault !== current;
  const providers = p.providers;
  const canSwitch = !!providers && !providers.locked && providers.choices.length > 1 && !p.readOnly;
  const isFavorite = !!current && !!models?.favorites?.includes(current);
  const showFavorite = !!models?.favorites && !!current && models.options.length > 0 && !p.readOnly;

  return (
    <header
      className={`chat-header${stripe ? ' has-stripe' : ''}`}
      style={stripe ? { borderLeftColor: stripe } : undefined}
      data-testid="chat-header"
    >
      {(project || item || phase) && (
        <div className="chat-context">
          {project && (
            <span className="chat-project">
              {project.emoji && <span className="chat-project-icon">{project.emoji} </span>}
              {project.name}
            </span>
          )}
          {item && (
            <span className="chat-item">
              {item.key && <span className="chat-item-key">{item.key}</span>} {item.title}
            </span>
          )}
          {phase && <span className="chat-phase">{phase}</span>}
        </div>
      )}
      <div className="chat-header-row">
        <span className="chat-title">{p.title ?? 'New session'}</span>
        {canSwitch ? (
          <select
            className="chat-provider-switch"
            aria-label="Provider"
            title="Choose the provider before the first message; it is fixed afterwards"
            value={providers.current}
            onChange={(e) => {
              const id = e.target.value;
              if ((id === 'copilot' || id === 'claude-code') && id !== providers.current) p.onPickProvider?.(id);
            }}
          >
            {providers.choices.map((c) => (
              <option key={c.id} value={c.id} disabled={!c.available} title={c.reason}>
                {c.label}
                {c.billing ? ` · ${ROUTE_NAME[c.billing]}` : ''}
                {c.available ? '' : ' (not available)'}
              </option>
            ))}
          </select>
        ) : (
          p.providerLabel && <span className="chat-provider">{p.providerLabel}</span>
        )}
        {p.billing && <BillingBadge billing={p.billing} />}
        {models && models.options.length > 0 && !p.readOnly ? (
          <select
            className="chat-model"
            aria-label="Model"
            value={current ?? ''}
            onChange={(e) => e.target.value && p.onPickModel(e.target.value)}
          >
            {!current && <option value="">Default model</option>}
            <ModelOptions models={models} />
          </select>
        ) : (
          currentLabel && <span className="chat-provider chat-model-label">{currentLabel}</span>
        )}
        {showFavorite && (
          <button
            type="button"
            className={`secondary chat-favorite${isFavorite ? ' is-favorite' : ''}`}
            aria-pressed={isFavorite}
            aria-label={isFavorite ? 'Remove from favourite models' : 'Add to favourite models'}
            title={isFavorite ? 'Remove from favourite models' : 'Add to favourite models (listed first)'}
            onClick={() => current && p.onToggleFavorite?.(current)}
          >
            {isFavorite ? '★' : '☆'}
          </button>
        )}
        {p.effort && !p.readOnly && <EffortSlider effort={p.effort} onPick={p.onPickEffort} />}
        {showMakeDefault && (
          <button
            type="button"
            className="secondary chat-make-default"
            title="New sessions in this project start with this model"
            onClick={() => current && p.onMakeDefault(current)}
          >
            Make project default
          </button>
        )}
        {p.wrapUp?.available && !p.readOnly && (
          <button
            type="button"
            className="secondary chat-wrap-up"
            title="Summarize this session (done, open questions, next steps) into the session and the work item's handoff.md"
            disabled={p.wrapUp.running}
            onClick={() => p.onWrapUp?.()}
          >
            {p.wrapUp.running ? 'Wrapping up…' : 'Wrap Up'}
          </button>
        )}
        {p.status === 'error' && <span className="chat-status chat-status-error">Error</span>}
        {p.readOnly && <span className="chat-status">Read-only</span>}
      </div>
    </header>
  );
}
