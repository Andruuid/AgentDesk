// One tool call in the chat (S-22): a collapsed line (status, title, kind)
// that expands to the input and the output. The output shown is cut by the
// host (protocol `forWebview`); the transcript keeps the full output.

import { memo } from 'react';
import type { ToolEntry } from './chatReducer';

const STATUS_TEXT: Record<ToolEntry['status'], string> = { running: 'running', ok: 'done', failed: 'failed' };
const STATUS_MARK: Record<ToolEntry['status'], string> = { running: '…', ok: '✓', failed: '✗' };

export const ToolCall = memo(function ToolCall({ tool }: { tool: ToolEntry }) {
  const input = formatInput(tool.input);
  return (
    <details className={`tool tool-${tool.status}`} data-call-id={tool.callId}>
      <summary>
        <span className="tool-mark" aria-label={STATUS_TEXT[tool.status]}>
          {STATUS_MARK[tool.status]}
        </span>
        <span className="tool-title">{tool.title}</span>
        <span className="tool-kind">{tool.tool}</span>
      </summary>
      {input && (
        <div className="tool-section">
          <div className="tool-label">Input</div>
          <pre>{input}</pre>
        </div>
      )}
      <div className="tool-section">
        <div className="tool-label">{tool.status === 'running' ? 'Output so far' : 'Output'}</div>
        <pre>{tool.output || (tool.status === 'running' ? '' : '(no output)')}</pre>
        {tool.error && <div className="tool-error">{tool.error}</div>}
      </div>
    </details>
  );
});

function formatInput(input: unknown): string {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return input;
  try {
    const json = JSON.stringify(input, null, 2);
    return json === '{}' ? '' : json;
  } catch {
    return String(input);
  }
}
