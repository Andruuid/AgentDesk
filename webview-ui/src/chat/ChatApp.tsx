import { type FormEvent, type KeyboardEvent, memo, useEffect, useReducer, useRef, useState } from 'react';
import { type WebviewToHost, parseHostMessage } from '../../../src/shared/protocol/chat';
import { ChatHeader } from './ChatHeader';
import { type ChatMessage, chatReducer, initialChatState } from './chatReducer';
import { PostContext } from './CodeBlock';
import { FilesTouched } from './FilesTouched';
import { Markdown } from './Markdown';
import { PermissionPrompt } from './PermissionPrompt';
import { ToolCall } from './ToolCall';
import { VaultCopyNotice } from './VaultCopyNotice';

export interface ChatAppProps {
  post(message: WebviewToHost): void;
}

export function ChatApp({ post }: ChatAppProps) {
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const [draft, setDraft] = useState('');
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>): void => {
      const parsed = parseHostMessage(event.data);
      if (!parsed.ok) {
        console.warn('AgentDesk chat: ignored a malformed message', parsed.error);
        return;
      }
      dispatch(parsed.message);
    };
    window.addEventListener('message', onMessage);
    post({ type: 'ready' });
    return () => window.removeEventListener('message', onMessage);
  }, [post]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [state.messages]);

  const send = (e?: FormEvent): void => {
    e?.preventDefault();
    const text = draft;
    if (!text.trim() || state.busy || state.readOnly) return;
    dispatch({ type: 'userSent', text });
    post({ type: 'send', text });
    setDraft('');
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) send(e);
  };

  return (
    <PostContext.Provider value={post}>
      <div className="chat">
        <ChatHeader
          title={state.title}
          providerLabel={state.providerLabel}
          header={state.header}
          models={state.models}
          status={state.status}
          readOnly={state.readOnly}
          onPickModel={(model) => {
            dispatch({ type: 'modelPicked', model });
            post({ type: 'setModel', model });
          }}
          onMakeDefault={(model) => post({ type: 'setDefaultModel', model })}
        />
        <main className="chat-messages" aria-live="polite">
          {state.messages.length === 0 && !state.readOnly && <p className="chat-empty">Send a message to start.</p>}
          {state.messages.map((m) => (
            <Message key={m.id} message={m} readOnly={state.readOnly} />
          ))}
          <div ref={endRef} />
        </main>
        <FilesTouched files={state.filesTouched} onOpen={(file) => post({ type: 'openFileTouched', file })} />
        <form className="chat-input" onSubmit={send}>
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder={
              state.readOnly ? 'This session is read-only.' : 'Message (Enter to send, Shift+Enter for a new line)'
            }
            disabled={state.readOnly}
            rows={3}
            aria-label="Message"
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
  return <div className={cls}>{message.role === 'assistant' ? <Markdown text={message.text} /> : message.text}</div>;
});
