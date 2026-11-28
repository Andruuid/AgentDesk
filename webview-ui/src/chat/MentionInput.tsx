// The chat input with `@file` and `#context` mentions (S-25). Typing `@` or
// `#` (at the start or after a space) opens a popup of suggestions that the
// host sends for each `mentionQuery`; Up/Down move, Enter/Tab choose,
// Escape closes. A chosen file replaces the typed token with its path and
// becomes a chip above the input; the chips go with the next message.
// Disabled suggestions (PDFs, binaries) show why and can't be chosen.
// Shift+Tab without an open popup cycles the chat mode (`onCycleMode`), as in
// Claude Code; with the popup open, Tab keeps choosing a suggestion.

import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Mention } from '../../../src/shared/protocol/chat';
import type { MentionResults } from './chatReducer';

export interface MentionInputProps {
  value: string;
  onChange(value: string): void;
  mentions: Mention[];
  onMentionsChange(mentions: Mention[]): void;
  /** The host's latest answer (from the reducer). */
  results?: MentionResults;
  /** Asks the host for suggestions. */
  onQuery(kind: Mention['kind'], text: string, requestId: number): void;
  /** Enter without an open popup. */
  onSubmit(): void;
  disabled: boolean;
  placeholder: string;
  /** Shift+Tab (no popup open): the next mode. Absent = Shift+Tab moves focus as usual. */
  onCycleMode?(): void;
}

interface ActiveQuery {
  kind: Mention['kind'];
  text: string;
  /** Index of the `@` / `#` in the value. */
  start: number;
  /** End of the token (the caret). */
  end: number;
  requestId: number;
}

/** `@src/a.ts` / `#ticket.md`: the name shown on chips (same as the transcript's). */
export function mentionLabel(m: Mention): string {
  return `${m.kind === 'context' ? '#' : '@'}${m.path}`;
}

/** The mention token that ends at `caret`, if any. */
export function tokenAt(value: string, caret: number): Omit<ActiveQuery, 'requestId'> | undefined {
  const before = value.slice(0, caret);
  const m = /(^|\s)([@#])([^\s@#]*)$/.exec(before);
  if (!m) return undefined;
  const start = m.index + m[1]!.length;
  return { kind: m[2] === '#' ? 'context' : 'file', text: m[3]!, start, end: caret };
}

export function MentionInput(p: MentionInputProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const nextId = useRef(1);
  const [query, setQuery] = useState<ActiveQuery | undefined>();
  const [index, setIndex] = useState(0);
  /** Start of a token closed with Escape: stays closed until the caret leaves it. */
  const [dismissed, setDismissed] = useState<number | undefined>();
  const caretAfter = useRef<number | undefined>(undefined);

  const results = query && p.results?.kind === query.kind ? p.results : undefined;
  const items = results?.items ?? [];
  const open = !!query && dismissed !== query.start;

  useEffect(() => setIndex(0), [results?.requestId]);

  useLayoutEffect(() => {
    const at = caretAfter.current;
    if (at === undefined || !ref.current) return;
    caretAfter.current = undefined;
    ref.current.setSelectionRange(at, at);
  });

  const update = (value: string, caret: number): void => {
    const t = tokenAt(value, caret);
    if (!t) {
      setQuery(undefined);
      setDismissed(undefined);
      return;
    }
    if (dismissed !== undefined && dismissed !== t.start) setDismissed(undefined);
    if (query && query.kind === t.kind && query.text === t.text && query.start === t.start) {
      if (query.end !== t.end) setQuery({ ...query, end: t.end });
      return;
    }
    const requestId = nextId.current++;
    setQuery({ ...t, requestId });
    p.onQuery(t.kind, t.text, requestId);
  };

  const choose = (i: number): boolean => {
    const item = items[i];
    if (!query || !item || item.disabledReason) return false;
    const prefix = query.kind === 'context' ? '#' : '@';
    const inserted = `${prefix}${item.path} `;
    const value = p.value.slice(0, query.start) + inserted + p.value.slice(query.end);
    caretAfter.current = query.start + inserted.length;
    p.onChange(value);
    if (!p.mentions.some((m) => m.kind === query.kind && m.path === item.path)) {
      p.onMentionsChange([...p.mentions, { kind: query.kind, path: item.path }]);
    }
    setQuery(undefined);
    return true;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Tab' && e.shiftKey && !open && p.onCycleMode) {
      e.preventDefault();
      p.onCycleMode();
      return;
    }
    if (open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!items.length) return;
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setIndex((i) => (i + step + items.length) % items.length);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setDismissed(query!.start);
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        if (items.length) {
          e.preventDefault();
          choose(index);
          return;
        }
        if (e.key === 'Tab') return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      p.onSubmit();
    }
  };

  const listId = 'mention-list';
  return (
    <div className="mention-input">
      {p.mentions.length > 0 && (
        <div className="mention-chips" aria-label="Attached files">
          {p.mentions.map((m) => (
            <span key={mentionLabel(m)} className="chip mention-chip" title={mentionLabel(m)}>
              {mentionLabel(m)}
              <button
                type="button"
                className="chip-remove"
                aria-label={`Remove ${mentionLabel(m)}`}
                onClick={() => p.onMentionsChange(p.mentions.filter((x) => x !== m))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {open && (
        <div className="mention-popup">
          {!results ? (
            <div className="mention-empty">Searching…</div>
          ) : items.length === 0 ? (
            <div className="mention-empty">{results.empty ?? 'No matches.'}</div>
          ) : (
            <ul id={listId} role="listbox" aria-label={query!.kind === 'context' ? 'Context files' : 'Files'}>
              {items.map((item, i) => (
                <li
                  key={item.path}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === index}
                  aria-disabled={item.disabledReason ? true : undefined}
                  className={['mention-item', i === index ? 'active' : '', item.disabledReason ? 'disabled' : '']
                    .filter(Boolean)
                    .join(' ')}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    choose(i);
                  }}
                  onMouseEnter={() => setIndex(i)}
                >
                  <span className="mention-label">{item.label}</span>
                  {item.detail && <span className="mention-detail">{item.detail}</span>}
                  {item.disabledReason && <span className="mention-reason">{item.disabledReason}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <textarea
        ref={ref}
        value={p.value}
        onChange={(e) => {
          p.onChange(e.target.value);
          update(e.target.value, e.target.selectionStart ?? e.target.value.length);
        }}
        onSelect={(e) => {
          const t = e.currentTarget;
          if (t.selectionStart === t.selectionEnd) update(t.value, t.selectionStart);
        }}
        onBlur={() => setQuery(undefined)}
        onKeyDown={onKeyDown}
        placeholder={p.placeholder}
        disabled={p.disabled}
        rows={3}
        aria-label="Message"
        aria-autocomplete="list"
        aria-expanded={open && items.length > 0}
        aria-controls={open && items.length > 0 ? listId : undefined}
        aria-activedescendant={open && items.length > 0 ? `${listId}-${index}` : undefined}
      />
    </div>
  );
}
