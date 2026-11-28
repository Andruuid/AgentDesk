// Modes on Claude Code: plan mode is the SDK's `plan`, ExitPlanMode goes to
// the plan card; acceptEdits / bypass never reach the SDK.
import * as os from 'node:os';
import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../types';
import { ClaudeCodeProvider } from './claudeProvider';
import { OK_CLI, scriptedSdk, sdkMsg, type Script } from './fakeClaudeSdk.testkit';

const results: { behavior: string; message?: string; updatedPermissions?: unknown }[] = [];

const script: Script = async function* (_prompt, q) {
  yield sdkMsg.init(q);
  const input = { plan: '1. Edit a.ts\n2. Run the tests' };
  yield sdkMsg.toolUse(q, 't1', 'ExitPlanMode', input);
  results.push(await q.canUseTool('ExitPlanMode', input, 't1'));
  yield sdkMsg.text(q, 'm_end', 'done');
  yield sdkMsg.result(q);
};

async function open(mode: 'plan' | 'bypass') {
  const { sdk, queries } = scriptedSdk(script);
  const p = new ClaudeCodeProvider({ load: async () => sdk, check: async () => OK_CLI as never });
  const s = await p.startSession({ cwd: os.tmpdir(), extraReadDirs: [], systemContext: '', mode });
  const events: AgentEvent[] = [];
  s.events((e) => events.push(e));
  return { s, events, queries };
}

describe('Claude Code modes', () => {
  it('plan mode: the SDK runs in plan, ExitPlanMode shows the plan and approval switches modes', async () => {
    results.length = 0;
    const { s, events, queries } = await open('plan');
    s.events((e) => {
      if (e.type === 'planApproval') queueMicrotask(() => s.respondPlan!(e.requestId, 'approveAcceptEdits'));
    });
    await s.send('plan it');
    expect(queries[0]!.options.permissionMode).toBe('plan');
    expect(events.find((e) => e.type === 'planApproval')).toMatchObject({ plan: '1. Edit a.ts\n2. Run the tests' });
    expect(events.find((e) => e.type === 'planResolved')).toMatchObject({ decision: 'approveAcceptEdits' });
    expect(results[0]).toMatchObject({ behavior: 'allow', updatedPermissions: [{ type: 'setMode', mode: 'default' }] });
    await new Promise((r) => setTimeout(r, 5));
    expect(queries[0]!.permissionModes).toEqual(['default']);
    await s.dispose();
  });

  it('keep planning denies with the feedback; bypass keeps the SDK at default', async () => {
    results.length = 0;
    const { s } = await open('plan');
    s.events((e) => {
      if (e.type === 'planApproval') queueMicrotask(() => s.respondPlan!(e.requestId, 'keepPlanning', 'add tests'));
    });
    await s.send('plan it');
    expect(results[0]!.behavior).toBe('deny');
    expect(results[0]!.message).toContain('add tests');
    await s.dispose();
    const b = await open('bypass');
    b.s.events((e) => {
      if (e.type === 'planApproval') queueMicrotask(() => b.s.respondPlan!(e.requestId, 'approveDefault'));
    });
    await b.s.send('x');
    expect(b.queries[0]!.options.permissionMode).toBe('default');
    await b.s.dispose();
  });
});
