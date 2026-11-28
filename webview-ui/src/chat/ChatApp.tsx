import { type FormEvent, memo, useEffect, useReducer, useRef, useState } from 'react';
import { type Mention, type WebviewToHost, parseHostMessage } from '../../../src/shared/protocol/chat';
import { ChatHeader } from './ChatHeader';
import { type ChatMessage, chatReducer, initialChatState } from './chatReducer';
import { PostContext } from './CodeBlock';
import { FilesTouched } from './FilesTouched';
import { Markdown } from './Markdown';
import { MentionInput, mentionLabel } from './MentionInput';
import { PermissionPrompt } from './PermissionPrompt';
import { ToolCall } from './ToolCall';
import { VaultCopyNotice } from './VaultCopyNotice';

export interface ChatAppProps {
  post(message: WebviewToHost): void;
}

export function ChatApp({ post }: ChatAppProps) {
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [draft, setDraft] = useState('');
  /** S-25: files chosen with `@` / `#` for the next message. */
  const [mentions, setMentions] = useState<Mention[]>([]);
  const endRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLElement>(null);
  /** S-34: a saved turn to scroll to (a search hit); `seq` makes a repeat request re-run. */
  const [reveal, setReveal] = useState<{ turn: number; seq: number }>();

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>): void => {
      const parsed = parseHostMessage(event.data);
      if (!parsed.ok) {
        console.warn('AgentDesk chat: ignored a malformed message', parsed.error);
        return;
      }
      const msg = parsed.message;
      // S-26 Continue: pre-fill an empty message box; never overwrite what the user typed.
      if (msg.type === 'draft') return setDraft((d) => (d.trim() ? d : msg.text));
      if (msg.type === 'revealTurn') return setReveal((r) => ({ turn: msg.turn, seq: (r?.seq ?? 0) + 1 }));
      dispatch(msg);
    };
    window.addEventListener('message', onMessage);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, [post]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [state.messages]);

  // Runs after the scroll-to-end above, so a reveal that arrives with the history wins.
  useEffect(() => {
    if (!reveal) return;
    const el = revealTarget(listRef.current, state.messages, reveal.turn);
    if (!el) return; // history not shown yet: retried when messages arrive
    el.scrollIntoView({ block: 'center' });
    el.classList.add('turn-highlight');
    setTimeout(() => el.classList.remove('turn-highlight'), HIGHLIGHT_MS);
    setReveal(undefined);
  }, [reveal, state.messages]);

  const send = (e?: FormEvent): void => {
    e?.preventDefault();
    const text = draft;
    if (!text.trim() || state.busy || state.readOnly) return;
    dispatch({ type: 'userSent', text, attachments: mentions.map(mentionLabel) });
    post({ type: 'send', text, ...(mentions.length ? { mentions } : {}) });
    setDraft('');
    setMentions([]);
  };

  return (
    <PostContext.Provider value={post}>
      <div className="chat">
        <ChatHeader
          title={state.title}
          providerLabel={state.providerLabel}
          billing={state.billing}
          header={state.header}
          models={state.models}
          status={state.status}
          readOnly={state.readOnly}
          onPickModel={(model) => {
            dispatch({ type: 'modelPicked', model });
            post({ type: 'setModel', model });
          }}
          onMakeDefault={(model) => post({ type: 'setDefaultModel', model })}
          wrapUp={state.wrapUp}
          onWrapUp={() => post({ type: 'wrapUp' })}
          providers={state.providers}
          onPickProvider={(provider) => post({ type: 'setProvider', provider })}
          onToggleFavorite={(model) => post({ type: 'toggleFavorite', model })}
          effort={state.effort}
          onPickEffort={(effort) => {
            dispatch({ type: 'effortPicked', effort });
            post({ type: 'setEffort', effort });
          }}
        />
        <main className="chat-messages" aria-live="polite" ref={listRef}>
          {state.messages.length === 0 && !state.readOnly && <p className="chat-empty">Send a message to start.</p>}
          {state.messages.map((m) => (
            <div key={m.id} className="msg-slot" data-turn={m.turn}>
              <Message message={m} readOnly={state.readOnly} />
            </div>
          ))}
          <div ref={endRef} />
        </main>
        <FilesTouched files={state.filesTouched} onOpen={(file) => post({ type: 'openFileTouched', file })} />
        <form className="chat-input" onSubmit={send}>
          <MentionInput
            value={draft}
            onChange={setDraft}
            mentions={mentions}
            onMentionsChange={setMentions}
            results={state.mentionResults}
            onQuery={(kind, text, requestId) => post({ type: 'mentionQuery', kind, text, requestId })}
            onSubmit={() => send()}
            placeholder={
              state.readOnly
                ? 'This session is read-only.'
                : 'Message (Enter to send, Shift+Enter for a new line, @ for files, # for context)'
            }
            disabled={state.readOnly}
          />
          {state.busy ? (
            <button type="button" className="secondary" onClick={() => post({ type: 'abort' })}>
              Stop
            </button>
          ) : (
            <button type="submit" disabled={!draft.trim() || state.readOnly}>
              Send
            </button>
          )}
        </form>
      </div>
    </PostContext.Provider>
  );
}

const HIGHLIGHT_MS = 2_000;

/**
 * The rendered element of saved turn `turn`, or of the first shown turn after
 * it (a file-edit turn has no line of its own). `.msg-slot` is
 * `display: contents`, so its first child is the box to scroll to.
 */
export function revealTarget(list: HTMLElement | null, messages: readonly ChatMessage[], turn: number): Element | null {
  if (!list) return null;
  const target = messages.find((m) => m.turn !== undefined && m.turn >= turn);
  if (!target) return null;
  return list.querySelector(`.msg-slot[data-turn="${target.turn}"]`)?.firstElementChild ?? null;
}

/** Memoized: while streaming, only the message whose text changed re-renders (and in it, only the last block). */
const Message = memo(function Message({ message, readOnly }: { message: ChatMessage; readOnly: boolean }) {
  if (message.tool) return <ToolCall tool={message.tool} />;
  if (message.permission) return <PermissionPrompt permission={message.permission} readOnly={readOnly} />;
  if (message.vaultCopy) return <VaultCopyNotice notice={message.vaultCopy} readOnly={readOnly} />;
  const cls = [
    'msg',
    `msg-${message.role}`,
    message.level ? `msg-${message.level}` : '',
    message.streaming ? 'streaming' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div className={cls}>
      {message.role === 'assistant' ? <Markdown text={message.text} /> : message.text}
      {message.attachments && message.attachments.length > 0 && (
        <div className="mention-chips sent" aria-label="Attached files">
          {message.attachments.map((name) => (
            <span key={name} className="chip mention-chip" title={name}>
              {name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
});
