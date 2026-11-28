// AgentDesk settings page. Every control writes through a typed message; the
// host saves it to the user settings and pushes the new SettingsView back, so
// the page always shows what is stored (also after edits elsewhere).

import { type KeyboardEvent, useEffect, useState } from 'react';
import {
  moveFavorite,
  parseSettingsHostMessage,
  type PathKey,
  type ProviderStatus,
  type SettingsModel,
  type SettingsProviderId,
  type SettingsView,
  type SettingsWebviewToHost,
  toggleFavorite,
} from '../../../src/shared/protocol/settings';

export interface SettingsAppProps {
  post(message: SettingsWebviewToHost): void;
}

const PROVIDERS: readonly { id: SettingsProviderId; name: string }[] = [
  { id: 'copilot', name: 'Copilot' },
  { id: 'claude-code', name: 'Claude Code' },
];

export const EFFORTS = ['default', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const EFFORT_LABELS: Record<(typeof EFFORTS)[number], string> = {
  default: 'Default (the model decides)',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

export const MODES = ['default', 'acceptEdits', 'plan', 'bypass'] as const;
const MODE_LABELS: Record<(typeof MODES)[number], string> = {
  default: 'Ask before edits',
  acceptEdits: 'Edit automatically',
  plan: 'Plan mode',
  bypass: 'Bypass permissions',
};

interface ModelList {
  models: SettingsModel[];
  error?: string;
}

export function SettingsApp({ post }: SettingsAppProps) {
  const [settings, setSettings] = useState<SettingsView | undefined>();
  const [status, setStatus] = useState<Partial<Record<SettingsProviderId, ProviderStatus>>>({});
  const [models, setModels] = useState<Partial<Record<SettingsProviderId, ModelList>>>({});
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>): void => {
      const parsed = parseSettingsHostMessage(event.data);
      if (!parsed.ok) {
        console.warn('AgentDesk settings: ignored a malformed message', parsed.error);
        return;
      }
      const msg = parsed.message;
      switch (msg.type) {
        case 'settings':
          setSettings(msg.settings);
          setError(undefined);
          return;
        case 'providerStatus':
          setStatus((s) => ({ ...s, [msg.status.provider]: msg.status }));
          return;
        case 'models':
          setModels((m) => ({
            ...m,
            [msg.provider]: { models: msg.models, ...(msg.error ? { error: msg.error } : {}) },
          }));
          return;
        case 'error':
          setError(msg.message);
          return;
      }
    };
    window.addEventListener('message', onMessage);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, [post]);

  if (!settings) return <p className="settings-empty">Loading settings…</p>;

  return (
    <main className="settings">
      <h1>AgentDesk Settings</h1>
      <p className="hint">
        Changes are saved right away to your user settings, never to a workspace&apos;s{' '}
        <code>.vscode/settings.json</code>.
      </p>
      {settings.overridden.length > 0 && (
        <p className="warning" role="note">
          Workspace settings override {settings.overridden.map((k) => `agentdesk.${k}`).join(', ')}; changes here apply
          where no workspace value is set.
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <ProvidersSection settings={settings} status={status} post={post} />
      <ModelsSection settings={settings} models={models} post={post} />
      <EffortSection settings={settings} post={post} />
      <ModeSection settings={settings} post={post} />
      <GeneralSection settings={settings} post={post} />
    </main>
  );
}

// ---- 1. Providers -----------------------------------------------------------

function ProvidersSection({
  settings,
  status,
  post,
}: {
  settings: SettingsView;
  status: Partial<Record<SettingsProviderId, ProviderStatus>>;
  post: SettingsAppProps['post'];
}) {
  return (
    <section aria-labelledby="sec-providers">
      <h2 id="sec-providers">Providers</h2>
      <fieldset>
        <legend>Default provider for new sessions</legend>
        {PROVIDERS.map((p) => {
          const s = status[p.id];
          return (
            <div className="provider" key={p.id}>
              <label className="radio">
                <input
                  type="radio"
                  name="default-provider"
                  value={p.id}
                  checked={settings.defaultProvider === p.id}
                  onChange={() => post({ type: 'setDefaultProvider', provider: p.id })}
                />
                <span className="provider-name">{p.name}</span>
              </label>
              <div className="provider-status" role="status" aria-live="polite" aria-label={`${p.name} status`}>
                <span className={`state state-${s?.state ?? 'checking'}`}>{s?.summary ?? 'Checking…'}</span>
                {s?.detail && <span className="detail">{s.detail}</span>}
                <span className="billing">
                  {s?.billing ?? (p.id === 'copilot' ? 'Billed: Copilot plan' : 'Billed: Anthropic')}
                </span>
              </div>
              <button
                type="button"
                className="secondary"
                disabled={!s || s.state === 'checking'}
                onClick={() => post({ type: 'recheck', provider: p.id })}
                aria-label={`Re-check ${p.name}`}
              >
                Re-check
              </button>
            </div>
          );
        })}
      </fieldset>
    </section>
  );
}

// ---- 2. Models --------------------------------------------------------------

export interface ModelRow {
  id: string;
  label: string;
  favorite: boolean;
  /** Not in the provider's list (added by hand, or the list is not loaded). */
  unlisted: boolean;
}

/** Favourites first (user order), then the provider's other models; unlisted favourites and default included. */
export function modelRows(
  provider: SettingsProviderId,
  listed: readonly SettingsModel[],
  favorites: readonly string[],
  defaultModel: string | undefined,
): ModelRow[] {
  const prefix = `${provider}:`;
  const favIds = favorites.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length));
  const byId = new Map(listed.map((m) => [m.id, m]));
  const rows: ModelRow[] = favIds.map((id) => ({
    id,
    label: byId.get(id)?.label ?? id,
    favorite: true,
    unlisted: !byId.has(id),
  }));
  const seen = new Set(favIds);
  for (const m of listed) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    rows.push({ id: m.id, label: m.label, favorite: false, unlisted: false });
  }
  if (defaultModel && !seen.has(defaultModel)) {
    rows.push({ id: defaultModel, label: defaultModel, favorite: false, unlisted: true });
  }
  return rows;
}

function ModelsSection({
  settings,
  models,
  post,
}: {
  settings: SettingsView;
  models: Partial<Record<SettingsProviderId, ModelList>>;
  post: SettingsAppProps['post'];
}) {
  return (
    <section aria-labelledby="sec-models">
      <h2 id="sec-models">Models</h2>
      <p className="hint">
        ★ marks a favourite: favourites come first in the chat&apos;s model picker. The default is used for new sessions
        (a project&apos;s own default model wins).
      </p>
      {PROVIDERS.map((p) => (
        <ProviderModels key={p.id} provider={p.id} name={p.name} list={models[p.id]} settings={settings} post={post} />
      ))}
    </section>
  );
}

function ProviderModels({
  provider,
  name,
  list,
  settings,
  post,
}: {
  provider: SettingsProviderId;
  name: string;
  list: ModelList | undefined;
  settings: SettingsView;
  post: SettingsAppProps['post'];
}) {
  const [draft, setDraft] = useState('');
  const defaultModel = settings.defaultModels[provider];
  const rows = modelRows(provider, list?.models ?? [], settings.favorites, defaultModel);
  const favCount = rows.filter((r) => r.favorite).length;
  const radioName = `default-model-${provider}`;
  const setFavorites = (favorites: string[]): void => post({ type: 'setFavorites', favorites });
  const add = (): void => {
    const id = draft.trim();
    if (!id) return;
    if (!settings.favorites.includes(`${provider}:${id}`))
      setFavorites(toggleFavorite(settings.favorites, provider, id));
    setDraft('');
  };
  return (
    <div className="provider-models">
      <h3>{name}</h3>
      {!list && <p className="hint">Loading models…</p>}
      {list?.error && <p className="error">{list.error}</p>}
      {list && !list.error && provider === 'copilot' && list.models.length <= 1 && (
        <p className="hint">Copilot lists only what your plan offers; add other model ids below.</p>
      )}
      <table className="models" aria-label={`${name} models`}>
        <thead>
          <tr>
            <th scope="col">Default</th>
            <th scope="col">Favourite</th>
            <th scope="col">Model</th>
            <th scope="col">Order</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <input
                type="radio"
                name={radioName}
                aria-label={`${name}: no default model (the provider decides)`}
                checked={!defaultModel}
                onChange={() => post({ type: 'setDefaultModel', provider })}
              />
            </td>
            <td />
            <td className="hint">Provider default</td>
            <td />
          </tr>
          {rows.map((r) => {
            const favIndex = r.favorite ? rows.filter((x) => x.favorite).indexOf(r) : -1;
            return (
              <tr key={r.id}>
                <td>
                  <input
                    type="radio"
                    name={radioName}
                    aria-label={`Default ${name} model: ${r.label}`}
                    checked={defaultModel === r.id}
                    onChange={() => post({ type: 'setDefaultModel', provider, model: r.id })}
                  />
                </td>
                <td>
                  <button
                    type="button"
                    className={`star${r.favorite ? ' on' : ''}`}
                    aria-pressed={r.favorite}
                    aria-label={`Favourite: ${r.label}`}
                    title={r.favorite ? 'Remove from favourites' : 'Add to favourites'}
                    onClick={() => setFavorites(toggleFavorite(settings.favorites, provider, r.id))}
                  >
                    {r.favorite ? '★' : '☆'}
                  </button>
                </td>
                <td>
                  <span>{r.label}</span>
                  {r.label !== r.id && <code className="model-id">{r.id}</code>}
                  {r.unlisted && <span className="tag">not listed</span>}
                </td>
                <td className="order">
                  {r.favorite && (
                    <>
                      <button
                        type="button"
                        className="icon"
                        aria-label={`Move ${r.label} up`}
                        disabled={favIndex === 0}
                        onClick={() => setFavorites(moveFavorite(settings.favorites, provider, r.id, -1))}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="icon"
                        aria-label={`Move ${r.label} down`}
                        disabled={favIndex === favCount - 1}
                        onClick={() => setFavorites(moveFavorite(settings.favorites, provider, r.id, 1))}
                      >
                        ↓
                      </button>
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="row">
        <label htmlFor={`add-model-${provider}`}>Add model id</label>
        <input
          id={`add-model-${provider}`}
          type="text"
          value={draft}
          placeholder={provider === 'claude-code' ? 'e.g. claude-opus-5-5' : 'e.g. gpt-5'}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add();
          }}
        />
        <button type="button" className="secondary" disabled={!draft.trim()} onClick={add}>
          Add as favourite
        </button>
      </div>
    </div>
  );
}

// ---- 3. Reasoning effort ----------------------------------------------------

function EffortSection({ settings, post }: { settings: SettingsView; post: SettingsAppProps['post'] }) {
  const index = Math.max(0, EFFORTS.indexOf(settings.effort));
  return (
    <section aria-labelledby="sec-effort">
      <h2 id="sec-effort">Reasoning effort</h2>
      <div className="row">
        <label htmlFor="effort">Default effort for new sessions</label>
        <input
          id="effort"
          type="range"
          min={0}
          max={EFFORTS.length - 1}
          step={1}
          value={index}
          aria-valuetext={EFFORT_LABELS[EFFORTS[index]!]}
          onChange={(e) => {
            const next = EFFORTS[Number(e.target.value)];
            if (next && next !== settings.effort) post({ type: 'setEffort', effort: next });
          }}
        />
        <output htmlFor="effort">{EFFORT_LABELS[EFFORTS[index]!]}</output>
      </div>
      <p className="hint">
        Claude Code uses it as the effort level. Copilot sends it as <code>reasoningEffort</code> on models that support
        it. VS Code LM ignores it.
      </p>
    </section>
  );
}

// ---- 3b. Default mode -------------------------------------------------------

function ModeSection({ settings, post }: { settings: SettingsView; post: SettingsAppProps['post'] }) {
  return (
    <section aria-labelledby="sec-mode">
      <h2 id="sec-mode">Mode</h2>
      <div className="row">
        <label htmlFor="defaultMode">Default mode for new sessions</label>
        <select
          id="defaultMode"
          value={settings.mode}
          onChange={(e) => {
            const next = MODES.find((m) => m === e.target.value);
            if (next && next !== settings.mode) post({ type: 'setDefaultMode', mode: next });
          }}
        >
          {MODES.map((m) => (
            <option key={m} value={m}>
              {MODE_LABELS[m]}
            </option>
          ))}
        </select>
      </div>
      <p className="hint">
        Change it per session in the message box (Shift+Tab cycles). Edit automatically approves file edits; Bypass
        approves everything. Requests that would copy vault content still ask. VS Code LM has no plan mode.
      </p>
    </section>
  );
}

// ---- 4. General -------------------------------------------------------------

function GeneralSection({ settings, post }: { settings: SettingsView; post: SettingsAppProps['post'] }) {
  return (
    <section aria-labelledby="sec-general">
      <h2 id="sec-general">General</h2>
      <PathField
        id="vaultPath"
        label="Vault folder"
        value={settings.vaultPath}
        effective={settings.vaultPathEffective}
        post={post}
      />
      <p className="warning">
        The vault must be outside every git repository: inside one, AgentDesk locks it for writes (git-guard).
      </p>
      <PathField
        id="worktreeRoot"
        label="Worktree folder"
        value={settings.worktreeRoot}
        effective={settings.worktreeRootEffective}
        post={post}
      />
      <p className="hint">
        Worktrees from ticket text go to &lt;folder&gt;/&lt;project&gt;/&lt;item&gt;; keep it outside the vault.
      </p>
      <div className="row">
        <label className="check">
          <input
            type="checkbox"
            checked={settings.notifications}
            onChange={(e) => post({ type: 'setToggle', key: 'notifications', value: e.target.checked })}
          />
          Notify when a session in a hidden panel finishes or needs input
        </label>
      </div>
      <div className="row">
        <label htmlFor="autoArchiveDays">Auto-archive Done items after (days, 0 = off)</label>
        <input
          id="autoArchiveDays"
          key={settings.autoArchiveDays}
          type="number"
          min={0}
          step={1}
          defaultValue={settings.autoArchiveDays}
          onKeyDown={blurOnEnter}
          onBlur={(e) => {
            const days = Number(e.target.value);
            if (Number.isInteger(days) && days >= 0 && days <= 36500) {
              if (days !== settings.autoArchiveDays) post({ type: 'setAutoArchiveDays', days });
            } else {
              e.target.value = String(settings.autoArchiveDays);
            }
          }}
        />
      </div>
      <div className="row">
        <label className="check">
          <input
            type="checkbox"
            checked={settings.allowRepoLocalContext}
            onChange={(e) => post({ type: 'setToggle', key: 'allowRepoLocalContext', value: e.target.checked })}
          />
          Allow repo-local context folders (<code>.agentdesk-context/</code>, listed in <code>.git/info/exclude</code>)
        </label>
      </div>
      <h3>Phases</h3>
      {settings.phasesWarning && <p className="warning">{settings.phasesWarning}</p>}
      <ol className="phases" aria-label="Phases in board order">
        {settings.phases.map((p) => (
          <li key={p.name}>{p.name}</li>
        ))}
      </ol>
      <button type="button" className="link" onClick={() => post({ type: 'openSettingsJson' })}>
        Edit in settings.json (<code>agentdesk.phases</code>)
      </button>
    </section>
  );
}

function PathField({
  id,
  label,
  value,
  effective,
  post,
}: {
  id: PathKey;
  label: string;
  value: string;
  effective: string;
  post: SettingsAppProps['post'];
}) {
  return (
    <div className="row">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        key={value}
        type="text"
        className="path"
        defaultValue={value}
        placeholder={effective}
        aria-describedby={`${id}-effective`}
        onKeyDown={blurOnEnter}
        onBlur={(e) => {
          if (e.target.value.trim() !== value.trim()) post({ type: 'setPath', key: id, value: e.target.value });
        }}
      />
      <button type="button" className="secondary" onClick={() => post({ type: 'browse', key: id })}>
        Browse…
      </button>
      <span id={`${id}-effective`} className="hint">
        In use: {effective}
      </span>
    </div>
  );
}

function blurOnEnter(e: KeyboardEvent<HTMLInputElement>): void {
  if (e.key === 'Enter') e.currentTarget.blur();
}
