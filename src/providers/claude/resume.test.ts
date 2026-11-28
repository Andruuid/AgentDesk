// S-38: reopening a Claude Code session (AC4): resume a known id, replay the
// transcript into a new Claude session when the id is unknown (checked up
// front, or the CLI's "no conversation found" error), warn when the cwd changed.
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentEvent, StartSessionOptions } from '../types';
import { ClaudeCodeProvider } from './claudeProvider';
import {
  cwdChangedNotice,
  isUnknownSession,
  planResume,
  REPLAYED_NOTICE,
  type ClaudeSessionInfo,
} from './claudeResume';
import { OK_CLI, scriptedSdk, sdkMsg, type Script } from './fakeClaudeSdk.testkit';

const cwd = path.resolve('/work/repo');
const history = [
  { role: 'user' as const, text: 'change the status' },
  { role: 'assistant' as const, text: 'It is reviewed now.' },
];
const opts: StartSessionOptions = {
  cwd,
  extraReadDirs: [],
  systemContext: 'ctx',
  history,
  providerSessionId: 'claude-1',
};

const echo: Script = async function* (prompt, q) {
  yield sdkMsg.init(q);
  yield sdkMsg.text(q, 'm1', `echo ${prompt}`);
  yield sdkMsg.result(q);
};

function provider(script: Script, sessions?: Map<string, ClaudeSessionInfo>) {
  const { sdk, queries } = scriptedSdk(script, sessions);
  const logs: string[] = [];
  const p = new ClaudeCodeProvider({
    load: async () => sdk,
    check: async () => OK_CLI as never,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
  return { p, queries, logs };
}

async function turn(s: Awaited<ReturnType<ClaudeCodeProvider['resumeSession']>>, text: string) {
  const events: AgentEvent[] = [];
  const sub = s.events((e) => events.push(e));
  await s.send(text);
  sub.dispose();
  return events;
}

describe('Claude Code resume (S-38, AC4)', () => {
  it('a stored providerSessionId Claude knows in this cwd is resumed, with no notice', async () => {
    const { p, queries } = provider(echo, new Map([['claude-1', { sessionId: 'claude-1', cwd }]]));
    const s = await p.resumeSession('ad-1', opts);
    expect(s.providerSessionId).toBe('claude-1');
    const events = await turn(s, 'next');
    expect(queries[0]!.options).toMatchObject({ resume: 'claude-1' });
    expect(String((queries[0]!.options.systemPrompt as { append: string }).append)).not.toMatch(/conversation so far/);
    expect(events.filter((e) => e.type === 'notice')).toEqual([]);
    expect(events.find((e) => e.type === 'session')).toMatchObject({ resumed: true });
    await p.dispose();
  });

  it('an id Claude does not know: the transcript replays into a new Claude session, with a notice and a new id', async () => {
    const { p, queries } = provider(echo, new Map());
    const s = await p.resumeSession('ad-1', opts);
    expect(s.providerSessionId).not.toBe('claude-1');
    const events = await turn(s, 'next');
    const o = queries[0]!.options;
    expect(o.resume).toBeUndefined();
    expect(o.sessionId).toBe(s.providerSessionId);
    expect((o.systemPrompt as { append: string }).append).toMatch(
      /The conversation so far[\s\S]*User: change the status[\s\S]*Assistant: It is reviewed now\./,
    );
    expect(events.find((e) => e.type === 'notice')).toEqual({
      type: 'notice',
      level: 'info',
      code: 'replayed',
      text: REPLAYED_NOTICE,
    });
    // A later query of the same session resumes the new id, without the replay.
    await turn(s, 'again');
    expect(queries).toHaveLength(1);
    await p.dispose();
  });

  it('a changed cwd warns, and the conversation continues in a new Claude session', async () => {
    const old = path.resolve('/old/place/repo');
    const { p, queries } = provider(echo, new Map([['claude-1', { sessionId: 'claude-1', cwd: old }]]));
    const s = await p.resumeSession('ad-1', opts);
    const events = await turn(s, 'next');
    expect(events.find((e) => e.type === 'notice')).toMatchObject({
      level: 'warning',
      code: 'cwdChanged',
      text: cwdChangedNotice(old, cwd),
    });
    expect(queries[0]!.options.resume).toBeUndefined();
    expect(s.providerSessionId).not.toBe('claude-1');
    await p.dispose();
  });

  it('without a lookup, the CLI\'s "no conversation found" falls back to the replay and resends the message', async () => {
    let calls = 0;
    const failing: Script = async function* (prompt, q) {
      calls++;
      if (q.options.resume) throw new Error(`No conversation found with session ID: ${String(q.options.resume)}`);
      yield* echo(prompt, q);
    };
    const { p, queries } = provider(failing);
    const s = await p.resumeSession('ad-1', opts);
    expect(s.providerSessionId).toBe('claude-1');
    const events = await turn(s, 'next');
    expect(calls).toBe(2);
    expect(queries).toHaveLength(2);
    expect(queries[1]!.options.resume).toBeUndefined();
    expect(queries[1]!.options.sessionId).toBe(s.providerSessionId);
    expect(s.providerSessionId).not.toBe('claude-1');
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
    expect(events.find((e) => e.type === 'notice')).toMatchObject({ code: 'replayed' });
    expect(events.find((e) => e.type === 'message')).toMatchObject({ text: 'echo next' });
    await p.dispose();
  });

  it('planResume: a session that never ran a turn starts under the same id; lookup errors try resume', async () => {
    expect(
      await planResume(
        'c',
        cwd,
        [],
        async () => undefined,
        () => 'new',
      ),
    ).toEqual({
      mode: 'fresh',
      providerSessionId: 'c',
      notices: [],
    });
    const failing = async () => {
      throw new Error('EACCES');
    };
    expect(await planResume('c', cwd, history, failing, () => 'new')).toMatchObject({
      mode: 'resume',
      providerSessionId: 'c',
    });
    // Same folder, other spelling (Windows): resumed.
    const info = async (_id: string, o?: { dir?: string }) =>
      o?.dir ? undefined : { sessionId: 'c', cwd: cwd.toUpperCase() };
    if (process.platform === 'win32') {
      expect(await planResume('c', cwd, history, info, () => 'new')).toMatchObject({ mode: 'resume' });
    }
    expect(isUnknownSession('No conversation found with session ID: x')).toBe(true);
    expect(isUnknownSession('rate limited')).toBe(false);
  });
});
