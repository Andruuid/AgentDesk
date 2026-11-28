// Reasoning effort on Claude Code: the Agent SDK `effort` option at query
// start, `applyFlagSettings({ effortLevel })` on a live query.
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { StartSessionOptions } from '../types';
import { ClaudeCodeProvider } from './claudeProvider';
import { OK_CLI, scriptedSdk, sdkMsg, type Script } from './fakeClaudeSdk.testkit';

const opts: StartSessionOptions = { cwd: path.resolve('/work/repo'), extraReadDirs: [], systemContext: 'ctx' };

const echo: Script = async function* (prompt, q) {
  yield sdkMsg.init(q);
  yield sdkMsg.text(q, 'm1', `echo ${prompt}`);
  yield sdkMsg.result(q);
};

function provider() {
  const { sdk, queries } = scriptedSdk(echo);
  const logs: string[] = [];
  const p = new ClaudeCodeProvider({
    load: async () => sdk,
    check: async () => OK_CLI as never,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
  return { p, queries, logs };
}

describe('Claude Code reasoning effort', () => {
  it('passes `effort` when the query starts; default sends none', async () => {
    const { p, queries } = provider();
    const s = await p.startSession({ ...opts, model: 'haiku', effort: 'low' });
    await s.send('a');
    expect(queries[0]!.options.effort).toBe('low');
    const d = await p.startSession(opts);
    await d.send('a');
    expect('effort' in queries[1]!.options).toBe(false);
    await s.dispose();
    await d.dispose();
  });

  it('a change mid-session goes to the live query before the next message (null = default)', async () => {
    const { p, queries } = provider();
    const s = await p.startSession(opts);
    await s.send('a');
    s.setEffort!('max');
    await s.send('b');
    expect(queries[0]!.flags).toEqual([{ effortLevel: 'max' }]);
    s.setEffort!(undefined);
    await s.send('c');
    expect(queries[0]!.flags).toEqual([{ effortLevel: 'max' }, { effortLevel: null }]);
    expect(queries).toHaveLength(1);
    await s.dispose();
  });

  it('set before the first message: the query starts with it', async () => {
    const { p, queries } = provider();
    const s = await p.startSession(opts);
    s.setEffort!('high');
    await s.send('a');
    expect(queries[0]!.options.effort).toBe('high');
    expect(queries[0]!.flags).toEqual([]);
    await s.dispose();
  });

  it('when the live change is refused, a new query resumes the session with the effort', async () => {
    const { p, queries, logs } = provider();
    const s = await p.startSession(opts);
    await s.send('a');
    queries[0]!.rejectFlags = true;
    s.setEffort!('medium');
    await s.send('b');
    expect(queries[0]!.closed).toBe(true);
    expect(queries).toHaveLength(2);
    expect(queries[1]!.options).toMatchObject({ effort: 'medium', resume: s.providerSessionId });
    expect(logs.some((l) => /changing the effort live failed/.test(l))).toBe(true);
    await s.dispose();
  });
});
