// Chat webview state (useReducer). Deltas append to their message; the final
// `message` event replaces the streamed text with the authoritative one.
// S-19: `init` may carry the saved turns of a reopened session, a title and
// read-only mode. S-20: `header` (project, item, phase) and `models` (picker).

import type { ChatHeaderInfo, HistoryItem, ModelOption, StreamEvent } from '../../../src/shared/protocol/chat';

type Level = 'info' | 'warning' | 'error';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'notice';
  text: string;
  streaming?: boolean;
  level?: Level;
}

export interface ChatState {
  sessionId?: string;
  providerLabel?: string;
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
}

export interface ModelsState {
  options: ModelOption[];
  current?: string;
  projectDefault?: string;
  canSetDefault: boolean;
}

export type ChatAction =
  | {
      type: 'init';
      sessionId: string;
      providerLabel: string;
      title?: string;
      history?: HistoryItem[];
      readOnly?: boolean;
    }
  | { type: 'title'; title: string }
  | { type: 'userSent'; text: string }
  | { type: 'stream'; events: StreamEvent[] }
  | { type: 'notice'; level: Level; text: string }
  | { type: 'header'; header: ChatHeaderInfo }
  | {
      type: 'models';
      models: ModelOption[];
      current?: string;
      projectDefault?: string;
      canSetDefault: boolean;
    }
  /** The user picked a model; shown at once, the host confirms with `models`. */
  | { type: 'modelPicked'; model: string };

export const initialChatState: ChatState = {
  messages: [],
  busy: false,
  readOnly: false,
  status: 'idle',
  nextUserId: 1,
  header: {},
};

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'init': {
      // A re-sent init (the webview was reloaded) replaces the shown history.
      const messages = action.history
        ? action.history.map((h, i): ChatMessage => ({
            id: `history:${i}`,
            role: h.role,
            text: h.text,
            ...(h.level ? { level: h.level } : {}),
          }))
        : state.messages;
      return {
        ...state,
        sessionId: action.sessionId,
        providerLabel: action.providerLabel,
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
        messages: [...state.messages, { id: `user:${state.nextUserId}`, role: 'user', text: action.text }],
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
        },
      };
    case 'modelPicked':
      return state.models ? { ...state, models: { ...state.models, current: action.model } } : state;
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
      const messages = state.messages.map((m) => (m.streaming ? { ...m, streaming: false } : m));
      if (e.reason === 'aborted') messages.push(notice(state, 'Stopped.', 'info'));
      return { ...state, busy: false, status: 'idle', messages };
    }
    case 'error': {
      const messages = state.messages.map((m) => (m.streaming ? { ...m, streaming: false } : m));
      return { ...state, busy: false, status: 'error', messages: [...messages, notice(state, e.message, 'error')] };
    }
    case 'notice':
      return { ...state, messages: [...state.messages, notice(state, e.text, e.level)] };
  }
}

function notice(state: ChatState, text: string, level: Level): ChatMessage {
  return { id: `notice:${state.messages.length}`, role: 'notice', text, level };
}
