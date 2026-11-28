// Chat webview state (useReducer). Deltas append to their message; the final
// `message` event replaces the streamed text with the authoritative one.

import type { StreamEvent } from '../../../src/shared/protocol/chat';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'notice';
  text: string;
  streaming?: boolean;
  level?: 'info' | 'error';
}

export interface ChatState {
  sessionId?: string;
  providerLabel?: string;
  messages: ChatMessage[];
  busy: boolean;
  nextUserId: number;
}

export type ChatAction =
  | { type: 'init'; sessionId: string; providerLabel: string }
  | { type: 'userSent'; text: string }
  | { type: 'stream'; events: StreamEvent[] };

export const initialChatState: ChatState = { messages: [], busy: false, nextUserId: 1 };

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'init':
      return { ...state, sessionId: action.sessionId, providerLabel: action.providerLabel };
    case 'userSent':
      return {
        ...state,
        busy: true,
        nextUserId: state.nextUserId + 1,
        messages: [...state.messages, { id: `user:${state.nextUserId}`, role: 'user', text: action.text }],
      };
    case 'stream':
      return action.events.reduce(applyEvent, state);
  }
}

function applyEvent(state: ChatState, e: StreamEvent): ChatState {
  switch (e.type) {
    case 'turnStart':
      return { ...state, busy: true };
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
      return { ...state, busy: false, messages };
    }
    case 'error':
      return { ...state, busy: false, messages: [...state.messages, notice(state, e.message, 'error')] };
  }
}

function notice(state: ChatState, text: string, level: 'info' | 'error'): ChatMessage {
  return { id: `notice:${state.messages.length}`, role: 'notice', text, level };
}
