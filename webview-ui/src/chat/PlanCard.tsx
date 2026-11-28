// Plan approval card (plan mode): the agent's plan as markdown with
// "Approve · edit automatically" / "Approve · ask before edits" / "Keep
// planning" (an optional feedback box, then the plan is denied with it).
// Once answered it collapses to one line, like an answered permission prompt.

import { memo, useContext, useState } from 'react';
import { MAX_PLAN_FEEDBACK } from '../../../src/shared/protocol/chat';
import type { PlanEntry } from './chatReducer';
import { PostContext } from './CodeBlock';
import { Markdown } from './Markdown';

type Decision = Exclude<PlanEntry['state'], 'pending'>;

export function planStateText(p: PlanEntry): string {
  switch (p.state) {
    case 'approveAcceptEdits':
      return 'Plan approved · edit automatically';
    case 'approveDefault':
      return 'Plan approved · ask before edits';
    case 'keepPlanning':
      return p.feedback ? `Kept planning: ${p.feedback}` : 'Kept planning';
    default:
      return 'Waiting for your answer';
  }
}

export const PlanCard = memo(function PlanCard({ plan: p, readOnly = false }: { plan: PlanEntry; readOnly?: boolean }) {
  const post = useContext(PostContext);
  const [sent, setSent] = useState<Decision | undefined>();
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const pending = p.state === 'pending';
  const answer = (decision: Decision): void => {
    if (sent || !pending) return;
    setSent(decision);
    const text = decision === 'keepPlanning' ? feedback.trim() : '';
    post({ type: 'planAnswer', requestId: p.requestId, decision, ...(text ? { feedback: text } : {}) });
  };
  if (!pending) {
    return (
      <div className={`plan-card plan-answered plan-${p.state}`} aria-label="Plan">
        <span className="plan-title">Plan</span>
        <span className="plan-state">{planStateText(p)}</span>
      </div>
    );
  }
  return (
    <div className="plan-card plan-pending" role="alertdialog" aria-label="Plan">
      <div className="plan-title">Plan</div>
      <div className="plan-body">
        <Markdown text={p.plan} />
      </div>
      {!readOnly && feedbackOpen && (
        <textarea
          className="plan-feedback"
          aria-label="What should change in the plan? (optional)"
          placeholder="What should change? (optional)"
          maxLength={MAX_PLAN_FEEDBACK}
          rows={3}
          value={feedback}
          autoFocus
          onChange={(e) => setFeedback(e.target.value)}
        />
      )}
      {readOnly ? (
        <div className="plan-state">{planStateText(p)}</div>
      ) : (
        <div className="permission-actions">
          {feedbackOpen ? (
            <>
              <button type="button" disabled={!!sent} onClick={() => answer('keepPlanning')}>
                Keep planning
              </button>
              <button type="button" className="secondary" disabled={!!sent} onClick={() => setFeedbackOpen(false)}>
                Back
              </button>
            </>
          ) : (
            <>
              <button type="button" disabled={!!sent} onClick={() => answer('approveAcceptEdits')}>
                Approve · edit automatically
              </button>
              <button type="button" className="secondary" disabled={!!sent} onClick={() => answer('approveDefault')}>
                Approve · ask before edits
              </button>
              <button type="button" className="secondary" disabled={!!sent} onClick={() => setFeedbackOpen(true)}>
                Keep planning
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
});
