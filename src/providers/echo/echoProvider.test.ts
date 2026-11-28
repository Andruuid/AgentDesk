import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../types';
import { EchoProvider, echoChunks } from './echoProvider';

const opts = { cwd: '.', extraReadDirs: [], systemContext: '' };

describe('EchoProvider', () => {
  it('answers "hello" with "echo: hello" in at least 2 deltas, then message and done', async () => {
    const session = await new EchoProvider({ delayMs: 0 }).startSession(opts);
    const events: AgentEvent[] = [];
    session.events((e) => events.push(e));
    await session.send('hello');

    const deltas = events.filter((e) => e.type === 'textDelta');
    expect(deltas.length).toBeGreaterThanOrEqual(2);
    expect(deltas.map((d) => d.text).join('')).toBe('echo: hello');
    expect(events.at(-2)).toMatchObject({ type: 'message', text: 'echo: hello' });
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'completed', text: 'echo: hello' });
  });

  it('stops on abort with reason aborted', async () => {
    const session = await new EchoProvider({ delayMs: 5 }).startSession(opts);
    const events: AgentEvent[] = [];
    session.events((e) => events.push(e));
    const turn = session.send('one two three four five');
    await session.abort();
    await turn;
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'aborted' });
  });

  it('keeps whitespace in chunks', () => {
    expect(echoChunks('a  b\n')).toEqual(['echo: ', 'a  ', 'b\n']);
  });
});
