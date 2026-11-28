// S-36: resume by `providerSessionId`, the replay fallback, and the SDK
// session's permission flow, against a fake `@microsoft/copilot-sdk` module.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type * as SdkModule from '@microsoft/copilot-sdk';
import type { AgentEvent, AgentSession, StartSessionOptions } from '../types';
import { CopilotSdkProvider } from './copilotSdkProvider';

const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-s36-resume-')));
afterAll(() => fs.rmSync(cwd, { recursive: true, force: true }));

interface Config {
  systemMessage: { content: string };
  events: { onEvent(e: { type: string; data?: unknown }): void };
  permissions: { onRequest(req: unknown): Promise<unknown> | unknown };
}

function fakeSdk(known: string[]) {
  const calls: { op: 'create' | 'resume'; id?: string; config: Config }[] = [];
  let created = 0;
  const session = (id: string, config: Config) => ({
    sessionId: id,
    config,
    send: async () => 'msg',
    abort: async () => undefined,
    disconnect: async () => undefined,
    setModel: async () => undefined,
  });
  class CopilotClient {
    async start() {}
    async stop() {}
    async forceStop() {}
    async getAuthStatus() {
      return { isAuthenticated: true };
    }
    async listModels() {
      return [];
    }
    async createSession(config: Config) {
      calls.push({ op: 'create', config });
      return session(`sdk-new-${++created}`, config);
    }
    async resumeSession(id: string, config: Config) {
      calls.push({ op: 'resume', id, config });
      if (!known.includes(id)) throw new Error('Session not found');
      return session(id, config);
    }
  }
  const sdk = { CopilotClient, RuntimeConnection: { forSpawnedStdio: () => ({}) } } as unknown as typeof SdkModule;
  return { sdk, calls };
}

const opts = (extra: Partial<StartSessionOptions> = {}): StartSessionOptions => ({
  cwd,
  extraReadDirs: [],
  systemContext: 'ctx',
  history: [
    { role: 'user', text: 'fix the bug' },
    { role: 'assistant', text: 'fixed in a.ts' },
  ],
  ...extra,
});

async function firstTurnEvents(s: AgentSession, end: () => void): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  s.events((e) => events.push(e));
  const sent = s.send('next');
  end();
  await sent;
  return events;
}

describe('Copilot SDK resume (S-36)', () => {
  it('a new session reports the SDK id as providerSessionId', async () => {
    const { sdk } = fakeSdk([]);
    const p = new CopilotSdkProvider({ load: async () => sdk });
    const s = await p.startSession(opts({ history: undefined }));
    expect(s.sessionId).toBe('sdk-new-1');
    expect(s.providerSessionId).toBe('sdk-new-1');
    expect(s.permissions).toBeDefined();
    await p.dispose();
  });

  it('resumes the SDK session named by providerSessionId, without replaying the transcript', async () => {
    const { sdk, calls } = fakeSdk(['sdk-a']);
    const p = new CopilotSdkProvider({ load: async () => sdk });
    const s = await p.resumeSession('agentdesk-1', opts({ providerSessionId: 'sdk-a' }));
    expect(calls.map((c) => [c.op, c.id])).toEqual([['resume', 'sdk-a']]);
    expect(calls[0]!.config.systemMessage.content).not.toContain('fixed in a.ts');
    expect(s.sessionId).toBe('agentdesk-1');
    expect(s.providerSessionId).toBe('sdk-a');
    const cfg = calls[0]!.config;
    const events = await firstTurnEvents(s, () => cfg.events.onEvent({ type: 'session.idle', data: {} }));
    expect(events.some((e) => e.type === 'notice')).toBe(false);
    await p.dispose();
  });

  it('without providerSessionId (S-35 sessions) resumes by the session id', async () => {
    const { sdk, calls } = fakeSdk(['sdk-old']);
    const p = new CopilotSdkProvider({ load: async () => sdk });
    const s = await p.resumeSession('sdk-old', opts());
    expect(calls.map((c) => [c.op, c.id])).toEqual([['resume', 'sdk-old']]);
    expect(s.providerSessionId).toBe('sdk-old');
    await p.dispose();
  });

  it('an unknown id: a new SDK session gets the transcript, with a notice, and becomes the providerSessionId', async () => {
    const { sdk, calls } = fakeSdk([]);
    const p = new CopilotSdkProvider({ load: async () => sdk });
    const s = await p.resumeSession('agentdesk-2', opts({ providerSessionId: 'sdk-gone' }));
    expect(calls.map((c) => [c.op, c.id])).toEqual([
      ['resume', 'sdk-gone'],
      ['create', undefined],
    ]);
    expect(calls[1]!.config.systemMessage.content).toContain('Assistant: fixed in a.ts');
    expect(s.sessionId).toBe('agentdesk-2');
    expect(s.providerSessionId).toBe('sdk-new-1');
    const cfg = calls[1]!.config;
    const events = await firstTurnEvents(s, () => cfg.events.onEvent({ type: 'session.idle', data: {} }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'notice', code: 'replayed' }));
    await p.dispose();
  });

  it('a write request waits for the inline answer; Stop denies a pending prompt', async () => {
    const { sdk, calls } = fakeSdk([]);
    const p = new CopilotSdkProvider({ load: async () => sdk });
    const s = await p.startSession(opts({ history: undefined }));
    const events: AgentEvent[] = [];
    s.events((e) => events.push(e));
    const onRequest = calls[0]!.config.permissions.onRequest;
    const file = path.join(cwd, 'a.txt');
    const req = {
      kind: 'write',
      toolCallId: 'w1',
      fileName: file,
      intention: 'Edit file',
      diff: '@@ -1 +1 @@\n-a\n+b\n',
      fileEdits: [{ before: { path: file, content: 'a' }, after: { path: file, content: 'b' } }],
      canOfferSessionApproval: true,
    };
    let settled = false;
    const answer = Promise.resolve(onRequest(req)).then((r) => ((settled = true), r));
    await new Promise((r) => setTimeout(r, 0));
    const asked = events.find((e) => e.type === 'permission');
    expect(asked).toMatchObject({ kind: 'edit', path: file, canAlwaysAllow: true });
    expect(settled).toBe(false);
    s.respond((asked as { requestId: string }).requestId, 'allow');
    expect(await answer).toEqual({ kind: 'approve-once' });

    const second = Promise.resolve(onRequest({ ...req, toolCallId: 'w2' }));
    await new Promise((r) => setTimeout(r, 0));
    await s.abort();
    expect(await second).toMatchObject({ kind: 'reject' });
    await s.dispose();
    await p.dispose();
  });
});
