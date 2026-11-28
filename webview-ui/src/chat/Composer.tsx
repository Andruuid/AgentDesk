// The message box and what belongs to it: above it the session's folder and
// git branch; inside it, under the text, the mode picker (applies at once;
// Shift+Tab in the text cycles it), the model picker (favourites
// from the settings page first), the reasoning-effort slider and the send / stop button.
// Model and effort apply from the next message.

import type { FormEvent, ReactNode } from 'react';
import {
  EFFORT_CHOICES,
  MODE_LABELS,
  type EffortChoice,
  type ModeChoice,
  type ModelOption,
} from '../../../src/shared/protocol/chat';
import type { EffortState, ModelsState, ModeState, WorkspaceState } from './chatReducer';

export interface ComposerProps {
  /** The text input (MentionInput). */
  input: ReactNode;
  workspace?: WorkspaceState;
  models?: ModelsState;
  effort?: EffortState;
  mode?: ModeState;
  readOnly: boolean;
  busy: boolean;
  canSend: boolean;
  onSubmit(e?: FormEvent): void;
  onStop(): void;
  onPickModel(model: string): void;
  onPickEffort?(effort: EffortChoice): void;
  onPickMode?(mode: ModeChoice): void;
}

const ICON = { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true } as const;

function FolderIcon() {
  return (
    <svg {...ICON} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round">
      <path d="M1.5 3.5h4.2l1.5 1.5h7.3v7.5h-13z" />
    </svg>
  );
}

function BranchIcon() {
  return (
    <svg {...ICON} fill="none" stroke="currentColor" strokeWidth="1.2">
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="4.5" r="1.5" />
      <path d="M4.5 5v6M11.5 6c0 3-2.5 3.5-6.2 5" />
    </svg>
  );
}

function SendIcon() {
  return (
    <svg {...ICON} fill="currentColor">
      <path d="M8 2.5 13 8l-1 1-3.3-3.5V13.5H7.3V5.5L4 9 3 8z" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg {...ICON} fill="currentColor">
      <rect x="4" y="4" width="8" height="8" rx="1" />
    </svg>
  );
}

/** The folder (start cut off when long) and, next to it, the branch. */
export function WorkspaceLine({ workspace }: { workspace: WorkspaceState }) {
  return (
    <div className="composer-context" data-testid="workspace-line">
      <span className="composer-folder" title={workspace.cwd}>
        <FolderIcon />
        <span className="composer-path">
          <bdi>{workspace.cwd}</bdi>
        </span>
      </span>
      {workspace.branch && (
        <span
          className="composer-branch"
          title={workspace.detached ? `Detached HEAD at ${workspace.branch}` : `Branch ${workspace.branch}`}
        >
          <BranchIcon />
          <span data-testid="workspace-branch">{workspace.branch}</span>
        </span>
      )}
    </div>
  );
}

/** Favourites first (`Favourites` group), then the rest (`All models`); one flat list without favourites. */
function ModelOptions({ models }: { models: ModelsState }) {
  const fav = new Set(models.favorites ?? []);
  const option = (m: ModelOption) => (
    <option key={m.id} value={m.id}>
      {m.label}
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

function ModelPicker(p: { models: ModelsState; onPick(model: string): void }) {
  const { models } = p;
  const current = models.current;
  return (
    <>
      <span className="composer-select">
        <select
          className="chat-model"
          aria-label="Model"
          title="Model, from the next message"
          value={current ?? ''}
          onChange={(e) => e.target.value && p.onPick(e.target.value)}
        >
          {!current && <option value="">Default model</option>}
          <ModelOptions models={models} />
        </select>
        <span className="composer-chevron" aria-hidden="true">
          ▾
        </span>
      </span>
    </>
  );
}

/** The next mode Shift+Tab picks: the one after `current` that the provider can do. */
export function nextMode(mode: ModeState): ModeChoice | undefined {
  const usable = mode.choices.filter((c) => c.available).map((c) => c.id);
  if (usable.length < 2) return undefined;
  const at = usable.indexOf(mode.mode);
  return usable[(at + 1) % usable.length];
}

function ModePicker({ mode, onPick }: { mode: ModeState; onPick?(m: ModeChoice): void }) {
  const disabled = mode.choices.length === 0;
  return (
    <span className={`composer-select chat-mode-wrap mode-${mode.mode}`}>
      <select
        className="chat-model chat-mode"
        aria-label="Mode"
        title={disabled ? mode.reason : 'Mode, applies at once (Shift+Tab in the message box cycles)'}
        value={mode.mode}
        disabled={disabled}
        onChange={(e) => {
          const next = mode.choices.find((c) => c.id === e.target.value);
          if (next?.available && next.id !== mode.mode) onPick?.(next.id);
        }}
      >
        {(disabled ? [{ id: mode.mode, available: true }] : mode.choices).map((c) => (
          <option key={c.id} value={c.id} disabled={!c.available} title={c.reason}>
            {MODE_LABELS[c.id]}
            {c.reason ? ` (${c.reason})` : ''}
          </option>
        ))}
      </select>
      <span className="composer-chevron" aria-hidden="true">
        ▾
      </span>
    </span>
  );
}

function EffortSlider({ effort, onPick }: { effort: EffortState; onPick?(e: EffortChoice): void }) {
  const index = Math.max(0, EFFORT_CHOICES.indexOf(effort.effort));
  const title = !effort.available
    ? effort.reason
    : (effort.note ?? 'Reasoning effort: how much the model thinks. Applies from the next message.');
  return (
    <label className={`chat-effort${effort.note ? ' has-note' : ''}`} title={title}>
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
  );
}

export function Composer(p: ComposerProps) {
  const showModels = !!p.models && p.models.options.length > 0 && !p.readOnly;
  const showEffort = !!p.effort && !p.readOnly;
  return (
    <form className="composer" onSubmit={p.onSubmit}>
      {p.workspace && <WorkspaceLine workspace={p.workspace} />}
      <div className="composer-box">
        {p.input}
        {!p.readOnly && (
          <div className="composer-toolbar">
            {p.mode && <ModePicker mode={p.mode} onPick={p.onPickMode} />}
            {showModels && <ModelPicker models={p.models!} onPick={p.onPickModel} />}
            {showEffort && <EffortSlider effort={p.effort!} onPick={p.onPickEffort} />}
            <span className="composer-spacer" />
            {p.busy ? (
              <button
                type="button"
                className="icon-button composer-send"
                aria-label="Stop"
                title="Stop"
                onClick={p.onStop}
              >
                <StopIcon />
              </button>
            ) : (
              <button
                type="submit"
                className="icon-button composer-send"
                aria-label="Send"
                title="Send (Enter)"
                disabled={!p.canSend}
              >
                <SendIcon />
              </button>
            )}
          </div>
        )}
      </div>
    </form>
  );
}
