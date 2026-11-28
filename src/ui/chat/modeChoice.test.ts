import { describe, expect, it, vi } from 'vitest';
import type { AgentMode } from '../../providers/types';
import type { HostToWebview } from '../../shared/protocol/chat';
import { ModeChoiceModule, NO_MODES_REASON } from './modeChoice';

function setup(initial: AgentMode, unsupported?: Partial<Record<AgentMode, string>>) {
  const posts: HostToWebview[] = [];
  const recorded: AgentMode[] = [];
  const session = {
    setMode: vi.fn(),
    respondPlan: vi.fn(),
    ...(unsupported ? { unsupportedModes: unsupported } : {}),
  };
  const m = new ModeChoiceModule({
    session,
    initial,
    view: { post: (x) => posts.push(x) },
    record: (x) => recorded.push(x),
  });
  return { m, session, posts, recorded };
}

describe('ModeChoiceModule', () => {
  it('applies a picked mode at once and records it; an unsupported one is refused', () => {
    const { m, session, posts, recorded } = setup('plan', { plan: 'vscode.lm has no plan mode.' });
    expect(m.current).toBe('default');
    m.onReady();
    expect(posts[0]).toMatchObject({ type: 'mode', mode: 'default' });
    expect((posts[0] as Extract<HostToWebview, { type: 'mode' }>).choices[2]).toEqual({
      id: 'plan',
      available: false,
      reason: 'vscode.lm has no plan mode.',
    });
    m.onWebviewMessage({ type: 'setMode', mode: 'bypass' });
    m.onWebviewMessage({ type: 'setMode', mode: 'plan' });
    expect(session.setMode.mock.calls).toEqual([['bypass']]);
    expect(recorded).toEqual(['bypass']);
    expect(posts.at(-1)).toMatchObject({ type: 'mode', mode: 'bypass' });
  });

  it('answers a pending plan, re-posts it on reload, and follows the approval', () => {
    const { m, session, posts, recorded } = setup('plan');
    m.onEvent({ type: 'planApproval', requestId: 'r1', plan: '1. do it' });
    m.onReady();
    expect(posts.at(-1)).toEqual({
      type: 'stream',
      events: [{ type: 'planApproval', requestId: 'r1', plan: '1. do it' }],
    });
    m.onWebviewMessage({ type: 'planAnswer', requestId: 'nope', decision: 'approveDefault' });
    m.onWebviewMessage({ type: 'planAnswer', requestId: 'r1', decision: 'approveAcceptEdits' });
    expect(session.respondPlan).toHaveBeenCalledTimes(1);
    m.onEvent({ type: 'planResolved', requestId: 'r1', decision: 'approveAcceptEdits' });
    expect(m.current).toBe('acceptEdits');
    expect(recorded).toEqual(['acceptEdits']);
    expect(posts.at(-1)).toMatchObject({ type: 'mode', mode: 'acceptEdits' });
  });

  it('a provider without modes gets a disabled picker', () => {
    const posts: HostToWebview[] = [];
    const m = new ModeChoiceModule({
      session: {},
      initial: 'bypass',
      view: { post: (x) => posts.push(x) },
      record: () => {},
    });
    m.onReady();
    expect(posts[0]).toEqual({ type: 'mode', mode: 'default', choices: [], reason: NO_MODES_REASON });
  });
});
