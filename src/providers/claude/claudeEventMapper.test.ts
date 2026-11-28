// Message shapes from the SDK types and the S-00 recording (spikes/out/claude.jsonl).
import { describe, expect, it } from 'vitest';
import type { AgentEvent } from '../types';
import { ClaudeEventMapper, errorCode, type ClaudeSdkMessage } from './claudeEventMapper';

const SID = 'sess-1';
const base = { session_id: SID, parent_tool_use_id: null, uuid: 'u' };
const init: ClaudeSdkMessage = { ...base, type: 'system', subtype: 'init', model: 'claude-haiku-4-5-20251001' };
const ev = (event: Record<string, unknown>): ClaudeSdkMessage => ({ ...base, type: 'stream_event', event });
const start = (id: string) => ev({ type: 'message_start', message: { id } });
const textStart = (index: number) =>
  ev({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
const delta = (index: number, text: string) =>
  ev({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
const assistant = (id: string, content: unknown[], extra: Record<string, unknown> = {}): ClaudeSdkMessage => ({
  ...base,
  type: 'assistant',
  message: { id, role: 'assistant', content },
  ...extra,
});
const result = (extra: Record<string, unknown>): ClaudeSdkMessage => ({
  ...base,
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.0012,
  usage: { input_tokens: 10, output_tokens: 5 },
  ...extra,
});

function run(mapper: ClaudeEventMapper, msgs: ClaudeSdkMessage[]): AgentEvent[] {
  return msgs.flatMap((m) => mapper.map(m));
}

describe('ClaudeEventMapper', () => {
  it('streams text, replaces it with the final block and ends with usage + done', () => {
    const m = new ClaudeEventMapper(SID, false, 'haiku');
    expect(m.beginTurn()).toEqual([{ type: 'session', sessionId: SID, resumed: false, model: 'haiku' }]);
    const events = run(m, [
      init,
      start('msg_1'),
      ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
      ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } }),
      assistant('msg_1', [{ type: 'thinking', thinking: '', signature: 'x' }]),
      textStart(1),
      delta(1, 'Hello'),
      delta(1, ' world'),
      assistant('msg_1', [{ type: 'text', text: 'Hello world' }]),
      ev({ type: 'message_stop' }),
      { ...base, type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } },
      result({ result: 'Hello world' }),
    ]);
    expect(events).toEqual([
      { type: 'textDelta', messageId: 'msg_1#1', text: 'Hello' },
      { type: 'textDelta', messageId: 'msg_1#1', text: ' world' },
      { type: 'message', messageId: 'msg_1#1', text: 'Hello world' },
      { type: 'usage', inputTokens: 10, outputTokens: 5, costUsd: 0.0012 },
      { type: 'done', reason: 'completed', text: 'Hello world' },
    ]);
    expect(m.turnRunning).toBe(false);
  });

  it('announces the init model when no model was chosen, once', () => {
    const m = new ClaudeEventMapper(SID, true);
    expect(m.beginTurn()).toEqual([{ type: 'session', sessionId: SID, resumed: true }]);
    expect(m.map(init)).toEqual([
      { type: 'session', sessionId: SID, resumed: true, model: 'claude-haiku-4-5-20251001' },
    ]);
    expect(m.map(init)).toEqual([]);
    m.setModel('opus');
    run(m, [result({})]);
    expect(m.beginTurn()).toEqual([{ type: 'session', sessionId: SID, resumed: true, model: 'opus' }]);
  });

  it('gives a final message without partials its own id', () => {
    const m = new ClaudeEventMapper(SID, false);
    m.beginTurn();
    expect(
      run(m, [assistant('msg_2', [{ type: 'text', text: 'A' }]), assistant('msg_3', [{ type: 'text', text: 'B' }])]),
    ).toEqual([
      { type: 'message', messageId: 'msg_2#t1', text: 'A' },
      { type: 'message', messageId: 'msg_3#t2', text: 'B' },
    ]);
  });

  it('maps an interrupt (error result, then a throw) to done aborted, keeping the streamed text', () => {
    const m = new ClaudeEventMapper(SID, false);
    m.beginTurn();
    run(m, [start('msg_4'), textStart(0), delta(0, '1\n2\n3')]);
    m.requestAbort();
    const events = run(m, [
      {
        ...base,
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
      },
      result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', usage: {} }),
    ]);
    expect(events).toEqual([
      { type: 'message', messageId: 'msg_4#0', text: '1\n2\n3' },
      { type: 'usage', costUsd: 0.0012 },
      { type: 'done', reason: 'aborted', text: '1\n2\n3' },
    ]);
    // The SDK throws afterwards: ignored, the turn has ended.
    expect(m.endTurn({ error: { message: 'Claude Code returned an error result' } })).toEqual([]);
  });

  it('maps an unknown model (assistant error, "success" result with is_error, then a throw) to one error', () => {
    const m = new ClaudeEventMapper(SID, false, 'nope');
    m.beginTurn();
    const events = run(m, [
      init,
      assistant('msg_5', [{ type: 'text', text: 'There is an issue with the selected model (nope).' }], {
        error: 'model_not_found',
      }),
      result({
        subtype: 'success',
        is_error: true,
        api_error_status: 404,
        terminal_reason: 'api_error',
        usage: {},
        total_cost_usd: 0,
      }),
    ]);
    expect(events).toEqual([
      { type: 'usage', costUsd: 0 },
      {
        type: 'error',
        code: 'modelNotFound',
        message: 'There is an issue with the selected model (nope).',
        retryable: false,
      },
    ]);
    expect(m.endTurn({ error: { message: 'thrown' } })).toEqual([]);
  });

  it('uses the HTTP status and errors[] when no assistant error came', () => {
    const m = new ClaudeEventMapper(SID, false);
    m.beginTurn();
    const [, error] = run(m, [
      result({
        subtype: 'error_during_execution',
        is_error: true,
        api_error_status: 429,
        errors: ['Too many requests'],
      }),
    ]);
    expect(error).toEqual({ type: 'error', code: 'rateLimit', message: 'Too many requests', retryable: true });
  });

  it('maps max turns to done maxTurns', () => {
    const m = new ClaudeEventMapper(SID, false);
    m.beginTurn();
    expect(run(m, [result({ subtype: 'error_max_turns', is_error: true })]).at(-1)).toEqual({
      type: 'done',
      reason: 'maxTurns',
      text: '',
    });
  });

  it('ends a turn from outside: a throw is an error, unless Stop was pressed', () => {
    const m = new ClaudeEventMapper(SID, false);
    m.beginTurn();
    expect(m.endTurn({ error: { message: 'Claude Code process exited with code 1' } })).toEqual([
      { type: 'error', code: 'unknown', message: 'Claude Code process exited with code 1', retryable: true },
    ]);
    m.beginTurn();
    m.requestAbort();
    expect(m.endTurn({ error: { message: 'Operation aborted' } })).toEqual([
      { type: 'done', reason: 'aborted', text: '' },
    ]);
  });

  it('drops subagent messages, tool results and messages outside a turn; shows tool use as status', () => {
    const m = new ClaudeEventMapper(SID, false);
    expect(m.map(assistant('msg_6', [{ type: 'text', text: 'late' }]))).toEqual([]);
    m.beginTurn();
    expect(m.map({ ...assistant('msg_7', [{ type: 'text', text: 'sub' }]), parent_tool_use_id: 'toolu_1' })).toEqual(
      [],
    );
    expect(
      m.map(ev({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Read' } })),
    ).toEqual([{ type: 'status', text: 'Claude is using Read…' }]);
    expect(m.map({ ...base, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } })).toEqual(
      [],
    );
  });

  it('maps the SDK error codes', () => {
    expect(errorCode('authentication_failed')).toBe('auth');
    expect(errorCode('billing_error')).toBe('billing');
    expect(errorCode('rate_limit')).toBe('rateLimit');
    expect(errorCode('overloaded')).toBe('network');
    expect(errorCode('max_output_tokens')).toBe('unknown');
  });
});
