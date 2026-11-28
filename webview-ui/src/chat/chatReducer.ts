// Chat webview state (useReducer). Deltas append to their message; the final
// `message` event replaces the streamed text with the authoritative one.
// S-19: `init` may carry the saved turns of a reopened session, a title and
// read-only mode. S-20: `header` (project, item, phase) and `models` (picker).
// S-22: tool calls are entries (`tool:<callId>`) that their result
// completes; permission prompts are entries (`perm:<requestId>`) that
// `permissionResolved` answers (a rule approval adds an answered entry).
// S-23: `filesTouched` replaces the session's files-touched chips.
// S-24: `vaultCopy` adds a red vault-copy notice (`vault:<id>`) or updates
// the one with that id in place.
// S-25: a user message carries the names of its attached files
// (`attachments`, shown as chips); `mentionResults` holds the latest
// suggestions for the mention popup (MentionInput matches its requestId).
// Provider switch (`providers`), favourites in `models`, reasoning effort
// (`effort`; `effortPicked` shows a slider move at once). `context`: the
// header's context-window meter (latest figures win).
// Modes: `mode` (picker state; `modePicked` shows a pick at once); plan
// approvals are entries (`plan:<requestId>`) that `planResolved` answers.

import type {
  BillingView,
  ChatHeaderInfo,
  ContextCategoryView,
  EffortChoice,
  HistoryItem,
  MentionItem,
  ModeChoice,
  ModelOption,
  ProviderChoiceView,
  StreamEvent,
  TouchedFileView,
  VaultCopyView,
} from '../../../src/shared/protocol/chat';

type Level = 'info' | 'warning' | 'error';
type ToolKind = Extract<StreamEvent, { type: 'toolCall' }>['kind'];
type Decision = Extract<StreamEvent, { type: 'permissionResolved' }>['decision'];

export interface ToolEntry {
  callId: string;
  tool: string;
  kind: ToolKind;
  title: string;
  input?: unknown;
  status: 'running' | 'ok' | 'failed';
  output: string;
  error?: string;
}

export interface PermissionEntry {
  requestId: string;
  kind: ToolKind;
  title: string;
  detail?: string;
  path?: string;
  command?: string;
  diff?: string;
  canAlwaysAllow: boolean;
  flag?: string;
  /** `pending` until answered. */
  state: 'pending' | Decision;
  by?: 'user' | 'rule';
  /** A rule of this mode approved it (not "Always"). */
  mode?: ModeChoice;
}

type PlanDecision = Extract<StreamEvent, { type: 'planResolved' }>['decision'];

/** A plan waiting for approval (plan mode), or its answer. */
export interface PlanEntry {
  requestId: string;
  plan: string;
  state: 'pending' | PlanDecision;
  feedback?: string;
}

export interface ModeState {
  mode: ModeChoice;
  choices: { id: ModeChoice; available: boolean; reason?: string }[];
  /** Why there is no choice (picker disabled). */
  reason?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'notice' | 'tool' | 'permission' | 'vaultCopy' | 'plan';
  text: string;
  streaming?: boolean;
  level?: Level;
  tool?: ToolEntry;
  permission?: PermissionEntry;
  vaultCopy?: VaultCopyView;
  plan?: PlanEntry;
  /** S-25: names of the files attached to a user message (`@src/a.ts`, `#ticket.md`). */
  attachments?: string[];
  /** S-34: transcript turn index of a saved message (scroll-to-turn). */
  turn?: number;
}

/** The host's answer to the last mention query (S-25). */
export interface MentionResults {
  requestId: number;
  kind: 'file' | 'context';
  items: MentionItem[];
  empty?: string;
}

export interface ChatState {
  sessionId?: string;
  providerLabel?: string;
  /** S-37: the billing badge. */
  billing?: BillingView;
  title?: string;
  /** No input (broken file, provider unavailable). */
  readOnly: boolean;
  messages: ChatMessage[];
  busy: boolean;
  /** Mirrors the session: `error` after a failed turn, until the next one starts (S-18). */
  status: 'idle' | 'running' | 'error';
  nextUserId: number;
  /** Project, item and phase (S-20); `{}` for the Inbox. */
  header: ChatHeaderInfo;
  /** Model picker (S-20); undefined until the host sent it. */
  models?: ModelsState;
  /** Files touched by the session (S-23), one chip each. */
  filesTouched: TouchedFileView[];
  /** S-25: suggestions for the mention popup. */
  mentionResults?: MentionResults;
  /** S-26 Wrap Up button; undefined until the host sent it (no button). */
  wrapUp?: { available: boolean; running: boolean };
  /** Provider switch; undefined until the host sent it (label only). */
  providers?: ProvidersState;
  /** Reasoning effort slider; undefined until the host sent it (no slider). */
  effort?: EffortState;
  /** The session's folder and git branch, above the message box; undefined = not shown. */
  workspace?: WorkspaceState;
  /** Mode picker; undefined until the host sent it (no picker). */
  mode?: ModeState;
  /** Context-window meter in the header; undefined = no figures yet (hidden). */
  context?: ContextState;
}

export interface ContextState {
  usedTokens: number;
  limitTokens: number;
  categories?: ContextCategoryView[];
}

export interface WorkspaceState {
  cwd: string;
  branch?: string;
  detached?: boolean;
}

export interface ProvidersState {
  current: string;
  choices: ProviderChoiceView[];
  locked: boolean;
}

export interface EffortState {
  effort: EffortChoice;
  available: boolean;
  reason?: string;
  note?: string;
}

export interface ModelsState {
  options: ModelOption[];
  current?: string;
  projectDefault?: string;
  canSetDefault: boolean;
  /** Favourite model ids, in the user's order; undefined = no ★ toggle. */
  favorites?: string[];
}

export type ChatAction =
  | {
      type: 'init';
      sessionId: string;
      providerLabel: string;
      title?: string;
      history?: HistoryItem[];
      readOnly?: boolean;
      billing?: BillingView;
    }
  | { type: 'title'; title: string }
  | { type: 'userSent'; text: string; attachments?: string[] }
  | { type: 'stream'; events: StreamEvent[] }
  | { type: 'notice'; level: Level; text: string }
  | { type: 'header'; header: ChatHeaderInfo }
  | {
      type: 'models';
      models: ModelOption[];
      current?: string;
      projectDefault?: string;
      canSetDefault: boolean;
      favorites?: string[];
    }
  | ({ type: 'providers' } & ProvidersState)
  | ({ type: 'effort' } & EffortState)
  /** The user moved the effort slider; shown at once, the host confirms with `effort`. */
  | { type: 'effortPicked'; effort: EffortChoice }
  /** The user picked a model; shown at once, the host confirms with `models`. */
  | { type: 'modelPicked'; model: string }
  | ({ type: 'mode' } & ModeState)
  /** The user picked a mode (picker or Shift+Tab); shown at once, the host confirms with `mode`. */
  | { type: 'modePicked'; mode: ModeChoice }
  | { type: 'filesTouched'; files: TouchedFileView[] }
  | { type: 'vaultCopy'; notice: VaultCopyView }
  | ({ type: 'mentionResults' } & MentionResults)
  | { type: 'wrapUp'; available: boolean; running: boolean }
  | ({ type: 'workspace' } & WorkspaceState)
  | ({ type: 'context' } & ContextState);

export const initialChatState: ChatState = {
  messages: [],
  busy: false,
  readOnly: false,
  status: 'idle',
  nextUserId: 1,
  header: {},
  filesTouched: [],
};

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'init': {
      // A re-sent init (the webview was reloaded) replaces the shown history.
      const messages = action.history ? action.history.map(fromHistory) : state.messages;
      return {
        ...state,
        sessionId: action.sessionId,
        providerLabel: action.providerLabel,
        billing: action.billing,
        title: action.title ?? state.title,
        readOnly: action.readOnly ?? false,
        messages,
      };
    }
    case 'title':
      return { ...state, title: action.title };
    case 'userSent':
      return {
        ...state,
        busy: true,
        status: 'running',
        nextUserId: state.nextUserId + 1,
        messages: [
          ...state.messages,
          {
            id: `user:${state.nextUserId}`,
            role: 'user',
            text: action.text,
            ...(action.attachments?.length ? { attachments: action.attachments } : {}),
          },
        ],
      };
    case 'stream':
      return action.events.reduce(applyEvent, state);
    case 'notice':
      return { ...state, messages: [...state.messages, notice(state, action.text, action.level)] };
    case 'header':
      return { ...state, header: action.header };
    case 'models':
      return {
        ...state,
        models: {
          options: action.models,
          canSetDefault: action.canSetDefault,
          ...(action.current ? { current: action.current } : {}),
          ...(action.projectDefault ? { projectDefault: action.projectDefault } : {}),
          ...(action.favorites ? { favorites: action.favorites } : {}),
        },
      };
    case 'providers':
      return { ...state, providers: { current: action.current, choices: action.choices, locked: action.locked } };
    case 'effort': {
      const { type: _type, ...effort } = action;
      return { ...state, effort };
    }
    case 'effortPicked':
      return state.effort ? { ...state, effort: { ...state.effort, effort: action.effort } } : state;
    case 'modelPicked':
      return state.models ? { ...state, models: { ...state.models, current: action.model } } : state;
    case 'mode': {
      const { type: _type, ...mode } = action;
      return { ...state, mode };
    }
    case 'modePicked':
      return state.mode ? { ...state, mode: { ...state.mode, mode: action.mode } } : state;
    case 'filesTouched':
      return { ...state, filesTouched: action.files };
    case 'wrapUp':
      return { ...state, wrapUp: { available: action.available, running: action.running } };
    case 'workspace': {
      const { type: _type, ...workspace } = action;
      return { ...state, workspace };
    }
    case 'context': {
      const { type: _type, ...context } = action;
      return { ...state, context };
    }
    case 'mentionResults': {
      const { type: _type, ...results } = action;
      return { ...state, mentionResults: results };
    }
    case 'vaultCopy': {
      const id = `vault:${action.notice.id}`;
      const msg: ChatMessage = { id, role: 'vaultCopy', text: '', level: 'error', vaultCopy: action.notice };
      const at = state.messages.findIndex((m) => m.id === id);
      if (at < 0) return { ...state, messages: [...state.messages, msg] };
      const messages = state.messages.slice();
      messages[at] = msg;
      return { ...state, messages };
    }
  }
}

function applyEvent(state: ChatState, e: StreamEvent): ChatState {
  switch (e.type) {
    case 'turnStart':
      return { ...state, busy: true, status: 'running' };
    case 'textDelta':
    case 'message': {
      const i = state.messages.findIndex((m) => m.id === e.messageId);
      const streaming = e.type === 'textDelta';
      if (i < 0) {
        return {
          ...state,
          messages: [...state.messages, { id: e.messageId, role: 'assistant', text: e.text, streaming }],
        };
      }
      const prev = state.messages[i]!;
      const messages = state.messages.slice();
      messages[i] = { ...prev, text: streaming ? prev.text + e.text : e.text, streaming };
      return { ...state, messages };
    }
    case 'done': {
      const messages = state.messages.map(settle);
      if (e.reason === 'aborted') messages.push(notice(state, 'Stopped.', 'info'));
      return { ...state, busy: false, status: 'idle', messages };
    }
    case 'error': {
      const messages = state.messages.map(settle);
      return { ...state, busy: false, status: 'error', messages: [...messages, notice(state, e.message, 'error')] };
    }
    case 'notice':
      return { ...state, messages: [...state.messages, notice(state, e.text, e.level)] };
    case 'toolCall': {
      const tool: ToolEntry = {
        callId: e.callId,
        tool: e.tool,
        kind: e.kind,
        title: e.title,
        ...(e.input !== undefined ? { input: e.input } : {}),
        status: 'running',
        output: '',
      };
      return upsert(state, { id: `tool:${e.callId}`, role: 'tool', text: e.title, tool });
    }
    case 'toolOutput':
      return updateTool(state, e.callId, (t) => ({ ...t, output: t.output + e.text }));
    case 'toolResult':
      return updateTool(state, e.callId, (t) => ({
        ...t,
        status: e.ok ? 'ok' : 'failed',
        output: e.output,
        ...(e.error ? { error: e.error } : {}),
      }));
    case 'permission': {
      const { type: _type, callId: _callId, ...rest } = e;
      const permission: PermissionEntry = { ...rest, state: 'pending' };
      return upsert(state, { id: `perm:${e.requestId}`, role: 'permission', text: e.title, permission });
    }
    case 'permissionResolved': {
      const id = `perm:${e.requestId}`;
      const i = state.messages.findIndex((m) => m.id === id);
      if (i >= 0) {
        const prev = state.messages[i]!;
        const messages = state.messages.slice();
        messages[i] = {
          ...prev,
          permission: { ...prev.permission!, state: e.decision, by: e.by, ...(e.mode ? { mode: e.mode } : {}) },
        };
        return { ...state, messages };
      }
      // Approved by an "Always" rule: no prompt was shown.
      const permission: PermissionEntry = {
        requestId: e.requestId,
        kind: e.kind ?? 'other',
        title: e.title ?? '',
        ...(e.path ? { path: e.path } : {}),
        canAlwaysAllow: false,
        state: e.decision,
        by: e.by,
        ...(e.mode ? { mode: e.mode } : {}),
      };
      return {
        ...state,
        messages: [...state.messages, { id, role: 'permission', text: permission.title, permission }],
      };
    }
    case 'planApproval': {
      const plan: PlanEntry = { requestId: e.requestId, plan: e.plan, state: 'pending' };
      return upsert(state, { id: `plan:${e.requestId}`, role: 'plan', text: e.plan, plan });
    }
    case 'planResolved': {
      const i = state.messages.findIndex((m) => m.id === `plan:${e.requestId}`);
      const prev = state.messages[i];
      if (!prev?.plan) return state;
      const messages = state.messages.slice();
      messages[i] = {
        ...prev,
        plan: { ...prev.plan, state: e.decision, ...(e.feedback ? { feedback: e.feedback } : {}) },
      };
      // Approved: the session continues in the chosen mode (the host confirms with `mode`).
      const next =
        e.decision === 'approveAcceptEdits' ? 'acceptEdits' : e.decision === 'approveDefault' ? 'default' : undefined;
      return { ...state, messages, ...(next && state.mode ? { mode: { ...state.mode, mode: next } } : {}) };
    }
  }
}

/** At turn end: streaming text stops, a tool still running did not finish. */
function settle(m: ChatMessage): ChatMessage {
  if (m.streaming) return { ...m, streaming: false };
  if (m.tool?.status === 'running')
    return { ...m, tool: { ...m.tool, status: 'failed', error: 'The tool did not finish.' } };
  return m;
}

function fromHistory(h: HistoryItem, i: number): ChatMessage {
  const base: ChatMessage = {
    id: `history:${i}`,
    role: h.role,
    text: h.text,
    ...(h.level ? { level: h.level } : {}),
    ...(h.attachments?.length ? { attachments: h.attachments } : {}),
    ...(h.turn !== undefined ? { turn: h.turn } : {}),
  };
  if (h.tool) {
    const { ok, ...t } = h.tool;
    return { ...base, id: `tool:${t.callId}`, tool: { ...t, status: ok ? 'ok' : 'failed' } };
  }
  if (h.permission) {
    return {
      ...base,
      permission: {
        requestId: `history:${i}`,
        kind: 'other',
        title: h.text,
        canAlwaysAllow: false,
        state: h.permission.decision,
        by: h.permission.by,
      },
    };
  }
  return base;
}

/** Replaces the message with the same id (a re-sent event) or appends it. */
function upsert(state: ChatState, message: ChatMessage): ChatState {
  const i = state.messages.findIndex((m) => m.id === message.id);
  if (i < 0) return { ...state, messages: [...state.messages, message] };
  const messages = state.messages.slice();
  messages[i] = message;
  return { ...state, messages };
}

function updateTool(state: ChatState, callId: string, fn: (t: ToolEntry) => ToolEntry): ChatState {
  const i = state.messages.findIndex((m) => m.id === `tool:${callId}`);
  const prev = state.messages[i];
  if (!prev?.tool) return state;
  const messages = state.messages.slice();
  messages[i] = { ...prev, tool: fn(prev.tool) };
  return { ...state, messages };
}

function notice(state: ChatState, text: string, level: Level): ChatMessage {
  return { id: `notice:${state.messages.length}`, role: 'notice', text, level };
}
