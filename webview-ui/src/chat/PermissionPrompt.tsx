// Inline permission prompt (S-22): what the agent wants to do (title,
// detail, path or command, the diff of a proposed edit) with Approve /
// Deny / Always for this session. "Always" is hidden when the request
// can't offer it (a flagged request, S-24, shows its reason in red and
// must be approved individually). Once answered it shows the decision.

import { memo, useContext, useState } from 'react';
import { MODE_LABELS } from '../../../src/shared/protocol/chat';
import type { PermissionEntry } from './chatReducer';
import { PostContext } from './CodeBlock';

type Decision = Exclude<PermissionEntry['state'], 'pending'>;

export function decisionText(p: PermissionEntry): string {
  if (p.by === 'rule' && p.mode) return `Approved by "${MODE_LABELS[p.mode]}"`;
  if (p.by === 'rule') return 'Approved by "Always for this session"';
  switch (p.state) {
    case 'allow':
      return 'Approved';
    case 'allowAlways':
      return 'Approved for this session';
    case 'deny':
      return 'Denied';
    default:
      return 'Waiting for your answer';
  }
}

export const PermissionPrompt = memo(function PermissionPrompt({
  permission: p,
  readOnly = false,
}: {
  permission: PermissionEntry;
  readOnly?: boolean;
}) {
  const post = useContext(PostContext);
  const [sent, setSent] = useState<Decision | undefined>();
  const pending = p.state === 'pending';
  const answer = (decision: Decision): void => {
    if (sent || !pending) return;
    setSent(decision);
    post({ type: 'permission', requestId: p.requestId, decision });
  };
  const cls = [
    'permission',
    pending ? 'permission-pending' : `permission-${p.state}`,
    p.flag ? 'permission-flagged' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div className={cls} role={pending ? 'alertdialog' : undefined} aria-label={p.title}>
      <div className="permission-head">
        <span className="permission-title">{p.title}</span>
        {p.detail && <span className="permission-detail">{p.detail}</span>}
      </div>
      {p.flag && <div className="permission-flag">{p.flag}</div>}
      {p.command && <pre className="permission-command">{p.command}</pre>}
      {pending && p.diff && <DiffView diff={p.diff} />}
      {pending && !readOnly ? (
        <div className="permission-actions">
          <button type="button" disabled={!!sent} onClick={() => answer('allow')}>
            Approve
          </button>
          <button type="button" className="secondary" disabled={!!sent} onClick={() => answer('deny')}>
            Deny
          </button>
          {p.canAlwaysAllow && (
            <button type="button" className="secondary" disabled={!!sent} onClick={() => answer('allowAlways')}>
              Always for this session
            </button>
          )}
        </div>
      ) : (
        <div className="permission-state">{decisionText(p)}</div>
      )}
    </div>
  );
});

function DiffView({ diff }: { diff: string }) {
  const lines = diff.replace(/\n$/, '').split('\n');
  return (
    <pre className="permission-diff">
      {lines.map((line, i) => (
        <div key={i} className={lineClass(line)}>
          {line || ' '}
        </div>
      ))}
    </pre>
  );
}

function lineClass(line: string): string {
  if (line.startsWith('+++') || line.startsWith('---')) return 'diff-file';
  if (line.startsWith('@@')) return 'diff-hunk';
  if (line.startsWith('+')) return 'diff-add';
  if (line.startsWith('-')) return 'diff-del';
  return 'diff-ctx';
}
