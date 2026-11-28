// Chat header (S-20): a stripe in the project's color, project (emoji
// icon), item key/title and phase, the session title, provider and model,
// with a model picker when the provider lists models. Picking a model
// applies to the next message; "Make project default" writes the project's
// `defaultModel`. S-26: "Wrap Up" (summary into the session and the item's
// handoff.md), shown when the provider can summarize. S-37: a billing
// badge, "Billed: Anthropic" / "Billed: Copilot plan" ("(inferred)" for
// older sessions whose route was guessed from their provider).

import { useEffect, useState } from 'react';
import type { BillingView, ChatHeaderInfo } from '../../../src/shared/protocol/chat';
import type { ModelsState } from './chatReducer';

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
        {p.providerLabel && <span className="chat-provider">{p.providerLabel}</span>}
        {p.billing && <BillingBadge billing={p.billing} />}
        {models && models.options.length > 0 && !p.readOnly ? (
          <select
            className="chat-model"
            aria-label="Model"
            value={current ?? ''}
            onChange={(e) => e.target.value && p.onPickModel(e.target.value)}
          >
            {!current && <option value="">Default model</option>}
            {models.options.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
                {m.id === models.projectDefault ? ' (project default)' : ''}
              </option>
            ))}
          </select>
        ) : (
          currentLabel && <span className="chat-provider chat-model-label">{currentLabel}</span>
        )}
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
