// A fenced code block in a reply (S-18): highlighted, with Copy and
// Insert at Cursor. Both go to the extension as protocol messages (the
// clipboard through vscode.env, the insert into the last active editor).

import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import type { WebviewToHost } from '../../../src/shared/protocol/chat';
import { highlightCode } from './mdBlocks';

export type Post = (message: WebviewToHost) => void;
export const PostContext = createContext<Post>(() => undefined);

export function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const post = useContext(PostContext);
  const html = useMemo(() => highlightCode(code, lang), [code, lang]);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  return (
    <div className="code-block">
      <div className="code-toolbar">
        <span className="code-lang">{lang || 'text'}</span>
        <button
          type="button"
          className="code-action"
          onClick={() => {
            post({ type: 'copyCode', code });
            setCopied(true);
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
        <button type="button" className="code-action" onClick={() => post({ type: 'insertCode', code })}>
          Insert at Cursor
        </button>
      </div>
      <pre>
        {/* highlightCode escapes all text: hljs output or markdown-it's escapeHtml. */}
        <code className={lang ? `hljs language-${lang}` : 'hljs'} dangerouslySetInnerHTML={{ __html: html }} />
      </pre>
    </div>
  );
}
