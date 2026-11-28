import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../types';
import {
  type ChatTurn,
  NO_MODEL_MESSAGE,
  estimateTokens,
  firstKeptTurn,
  mapLmError,
  requestPrompt,
  toLmMessages,
} from './lmMessages';
import { type LmModelPort, type LmPort, LmSession } from './lmSession';

const factory = {
  user: (text: string) => ({ role: 'U', text }),
  assistant: (text: string) => ({ role: 'A', text }),
};

describe('toLmMessages', () => {
  it('puts the system context first, then the history in order, then the prompt', () => {
    const history: ChatTurn[] = [
      { role: 'user', text: 'q1' },
      { role: 'assistant', text: 'a1' },
      { role: 'user', text: 'q2' },
      { role: 'assistant', text: '' },
    ];
    expect(toLmMessages(factory, 'ctx', history, 'q3')).toEqual([
      { role: 'U', text: 'ctx' },
      { role: 'U', text: 'q1' },
      { role: 'A', text: 'a1' },
      { role: 'U', text: 'q2' },
      { role: 'U', text: 'q3' },
    ]);
    expect(toLmMessages(factory, '  ', [], 'hi')).toEqual([{ role: 'U', text: 'hi' }]);
  });
});

describe('mapLmError', () => {
  const lmError = (code: string, message = code) => Object.assign(new Error(message), { code });

  it('maps declined consent, blocked, not found and others to readable text', () => {
    expect(mapLmError(lmError('NoPermissions'))).toMatchObject({
      code: 'auth',
      message: expect.stringMatching(/Allow/),
    });
    expect(mapLmError(lmError('Blocked'))).toMatchObject({ code: 'rateLimit' });
    expect(mapLmError(lmError('NotFound'))).toMatchObject({ code: 'modelNotFound', message: NO_MODEL_MESSAGE });
    expect(mapLmError(new Error('getaddrinfo ENOTFOUND api'))).toMatchObject({ code: 'network' });
    expect(mapLmError('boom')).toMatchObject({ code: 'unknown', message: 'Copilot request failed. (boom)' });
  });
});

interface FakeCall {
  history: ChatTurn[];
  prompt: string;
}

function fakePort(opts: { chunks?: string[]; model?: boolean; throwOn?: unknown; gate?: Promise<void> } = {}) {
  const calls: FakeCall[] = [];
  const model: LmModelPort = {
    id: 'gpt-test',
    async *stream(_ctx, history, prompt, signal) {
      calls.push({ history: history.map((t) => ({ ...t })), prompt });
      if (opts.throwOn) throw opts.throwOn;
      for (const [i, c] of (opts.chunks ?? ['Hel', 'lo']).entries()) {
        if (i === 1 && opts.gate) await opts.gate;
        if (signal.aborted) throw Object.assign(new Error('Canceled'), { name: 'Canceled' });
        yield c;
      }
    },
  };
  const port: LmPort = { selectModel: async () => (opts.model === false ? undefined : model) };
  return { port, calls };
}

function record(session: LmSession): AgentEvent[] {
  const events: AgentEvent[] = [];
  session.events((e) => events.push(e));
  return events;
}

describe('LmSession', () => {
  it('streams deltas, then message and done', async () => {
    const s = new LmSession('s1', fakePort().port, '');
    const events = record(s);
    await s.send('hi');
    expect(events.filter((e) => e.type === 'textDelta').map((e) => (e as { text: string }).text)).toEqual([
      'Hel',
      'lo',
    ]);
    expect(events.at(-2)).toMatchObject({ type: 'message', text: 'Hello' });
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'completed', text: 'Hello' });
    expect(s.status).toBe('idle');
  });

  it('puts attached files into the request after the prompt (S-25)', async () => {
    const { port, calls } = fakePort({ chunks: ['A1'] });
    const s = new LmSession('s1', port, 'ctx');
    const block = 'Attached file: src/a.ts\n```ts\nx\n```';
    await s.send('Q1', [{ name: '@src/a.ts', text: block }]);
    expect(calls[0]!.prompt).toBe(`Q1\n\n${block}`);
    expect(requestPrompt('Q', undefined)).toBe('Q');
  });

  it('sends the earlier turns with the second message', async () => {
    const { port, calls } = fakePort({ chunks: ['A1'] });
    const s = new LmSession('s1', port, 'ctx');
    await s.send('Q1');
    await s.send('Q2');
    expect(calls[1]).toEqual({
      prompt: 'Q2',
      history: [
        { role: 'user', text: 'Q1' },
        { role: 'assistant', text: 'A1' },
      ],
    });
  });

  it('Stop cancels the request and keeps the partial text', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = new LmSession('s1', fakePort({ chunks: ['part', 'rest'], gate }).port, '');
    const events = record(s);
    const turn = s.send('hi');
    await new Promise((r) => setTimeout(r, 0));
    await s.abort();
    release();
    await turn;
    expect(events.at(-2)).toMatchObject({ type: 'message', text: 'part' });
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'aborted', text: 'part' });
    expect(s.turns).toEqual([
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'part' },
    ]);
    expect(s.status).toBe('idle');
  });

  it('no model: a readable error and status error', async () => {
    const s = new LmSession('s1', fakePort({ model: false }).port, '');
    const events = record(s);
    await s.send('hi');
    expect(events.at(-1)).toEqual({ type: 'error', code: 'modelNotFound', message: NO_MODEL_MESSAGE, retryable: true });
    expect(s.status).toBe('error');
  });

  it('declined consent: a readable error, status error, and the turn is not kept', async () => {
    const s = new LmSession(
      's1',
      fakePort({ throwOn: Object.assign(new Error('denied'), { code: 'NoPermissions' }) }).port,
      '',
    );
    const events = record(s);
    await s.send('hi');
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'auth' });
    expect(s.status).toBe('error');
    expect(s.turns).toEqual([]);
  });
});

describe('history over the model limit (S-19)', () => {
  const turns = (n: number): ChatTurn[] =>
    Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `t${i}` }) as ChatTurn);

  it('firstKeptTurn drops the oldest turns and never starts on an assistant turn', () => {
    const h = turns(6);
    expect(firstKeptTurn(h, [10, 10, 10, 10, 10, 10], 60)).toBe(0);
    expect(firstKeptTurn(h, [10, 10, 10, 10, 10, 10], 45)).toBe(2);
    expect(firstKeptTurn(h, [50, 1, 1, 1, 1, 1], 10)).toBe(2);
    expect(firstKeptTurn(h, [10, 10, 10, 10, 10, 100], 50)).toBe(6);
    expect(estimateTokens('x'.repeat(10))).toBe(3);
  });

  it('a resumed session sends the saved turns, trimmed to the limit with one notice', async () => {
    const calls: ChatTurn[][] = [];
    const model: LmModelPort = {
      id: 'small-model',
      maxInputTokens: 100,
      countTokens: async (text) => text.length, // 1 token per char
      async *stream(_ctx, history) {
        calls.push(history.map((t) => ({ ...t })));
        yield 'ok';
      },
    };
    const saved: ChatTurn[] = [
      { role: 'user', text: 'u'.repeat(160) },
      { role: 'assistant', text: 'a'.repeat(160) },
      { role: 'user', text: 'short q' },
      { role: 'assistant', text: 'short a' },
    ];
    const s = new LmSession('s1', { selectModel: async () => model }, '', undefined, saved);
    const events = record(s);
    await s.send('next');
    expect(calls[0]).toEqual(saved.slice(2));
    expect(events.find((e) => e.type === 'session')).toMatchObject({ resumed: true });
    const notices = events.filter((e) => e.type === 'notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ level: 'warning', code: 'historyTrimmed' });
    expect(s.turns).toHaveLength(6); // memory (and the transcript) keep everything
    await s.send('again');
    expect(events.filter((e) => e.type === 'notice')).toHaveLength(1); // same cut: no repeat
  });

  it('without a known limit everything is sent', async () => {
    const { port, calls } = fakePort();
    const s = new LmSession('s1', port, '', undefined, [
      { role: 'user', text: 'q' },
      { role: 'assistant', text: 'a' },
    ]);
    await s.send('n');
    expect(calls[0]?.history).toHaveLength(2);
  });
});

describe('LmSession model switch (S-20)', () => {
  it('the next message uses the picked model and reports it with a session event', async () => {
    const asked: (string | undefined)[] = [];
    const model = (id: string): LmModelPort => ({
      id,
      async *stream() {
        yield `from ${id}`;
      },
    });
    const port: LmPort = {
      selectModel: async (preferred) => {
        asked.push(preferred);
        return model(preferred ?? 'gpt-default');
      },
    };
    const s = new LmSession('s1', port, '', 'gpt-a');
    const events = record(s);
    await s.send('one');
    await s.send('two');
    s.setModel('gpt-b');
    await s.send('three');
    expect(asked).toEqual(['gpt-a', 'gpt-b']);
    expect(events.filter((e) => e.type === 'session').map((e) => (e as { model?: string }).model)).toEqual([
      'gpt-a',
      'gpt-b',
    ]);
    expect(events.filter((e) => e.type === 'message').map((e) => (e as { text: string }).text)).toEqual([
      'from gpt-a',
      'from gpt-a',
      'from gpt-b',
    ]);
  });
});
