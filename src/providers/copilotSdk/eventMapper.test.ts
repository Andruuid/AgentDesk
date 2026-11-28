// Event shapes recorded from @microsoft/copilot-sdk 2.0.4 (S-35 manual run)
// and the S-00 notes (docs/provider-events.md); ids shortened.
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CopilotEventMapper, mapSdkError, type SdkEvent } from './eventMapper';

const ev = (type: string, data: Record<string, unknown> = {}): SdkEvent => ({ type, data });
const delta = (messageId: string, deltaContent: string) => ev('assistant.message_delta', { messageId, deltaContent });

function run(m: CopilotEventMapper, events: SdkEvent[]) {
  return events.flatMap((e) => m.map(e));
}

describe('CopilotEventMapper', () => {
  it('maps a streamed reply: model, auto pick, deltas, final message, done', () => {
    const m = new CopilotEventMapper('s1', false);
    // Before the turn: session.start and the startup model (onEvent at creation).
    expect(run(m, [ev('session.start', { sessionId: 's1', copilotVersion: '1.0.117' })])).toEqual([]);
    expect(run(m, [ev('session.model_change', { previousModel: null, newModel: 'auto', source: 'startup' })])).toEqual(
      [],
    );
    // Announced when the turn starts, as the chat listens by then.
    expect(m.beginTurn()).toEqual([{ type: 'session', sessionId: 's1', model: 'auto', resumed: false }]);
    const out = run(m, [
      ev('session.auto_mode_resolved', { chosenModel: 'mai-code-2-flash', candidateModels: ['mai-code-2-flash'] }),
      ev('model.turn_started', {}),
      ev('assistant.turn_start', { turnId: '0' }),
      ev('assistant.message_start', { messageId: 'm1', phase: 'final_answer' }),
      ev('assistant.streaming_delta', { totalResponseSizeBytes: 5 }),
      delta('m1', 'hello'),
      delta('m1', ' from'),
      delta('m1', ''),
      ev('assistant.message', {
        messageId: 'm1',
        content: 'hello from sdk.',
        model: 'mai-code-2-flash',
        toolRequests: [],
      }),
      ev('assistant.turn_end', { turnId: '0' }),
      ev('session.usage_checkpoint', { totalNanoAiu: 1 }),
      ev('assistant.idle', {}),
      ev('session.idle', { mode: 'interactive' }),
    ]);
    expect(out).toEqual([
      { type: 'notice', level: 'info', code: 'autoModel', text: 'Copilot auto mode picked mai-code-2-flash.' },
      { type: 'textDelta', messageId: 'm1', text: 'hello' },
      { type: 'textDelta', messageId: 'm1', text: ' from' },
      { type: 'message', messageId: 'm1', text: 'hello from sdk.' },
      { type: 'done', reason: 'completed', text: 'hello from sdk.' },
    ]);
    expect(m.turnRunning).toBe(false);
  });

  it('announces each model change once, with the resumed flag', () => {
    const m = new CopilotEventMapper('s2', true);
    expect(m.beginTurn()).toEqual([]);
    expect(m.map(ev('session.model_change', { newModel: 'gpt-5' }))).toEqual([
      { type: 'session', sessionId: 's2', model: 'gpt-5', resumed: true },
    ]);
    expect(m.map(ev('session.model_change', { newModel: 'gpt-5' }))).toEqual([]);
    expect(m.currentModel).toBe('gpt-5');
  });

  it('reports the same auto pick only once per session', () => {
    const m = new CopilotEventMapper('s1', false);
    m.beginTurn();
    expect(m.map(ev('session.auto_mode_resolved', { chosenModel: 'a' }))).toHaveLength(1);
    expect(m.map(ev('session.auto_mode_resolved', { chosenModel: 'a' }))).toEqual([]);
    expect(m.map(ev('session.auto_mode_resolved', { chosenModel: 'b' }))).toHaveLength(1);
  });

  it('Stop mid-stream: keeps the streamed text as the message, then done(aborted)', () => {
    const m = new CopilotEventMapper('s1', false);
    m.beginTurn();
    const out = run(m, [
      delta('m2', '1\n'),
      delta('m2', '2\n'),
      ev('abort', { reason: 'user_initiated' }),
      delta('m2', '3\n'),
      ev('session.info', { infoType: 'cancellation' }),
      ev('assistant.turn_end', {}),
      ev('session.idle', { aborted: true, mode: 'interactive' }),
    ]);
    expect(out.slice(-2)).toEqual([
      { type: 'message', messageId: 'm2', text: '1\n2\n3\n' },
      { type: 'done', reason: 'aborted', text: '1\n2\n3\n' },
    ]);
  });

  it('ends the turn at session.error and ignores the idle after it', () => {
    const m = new CopilotEventMapper('s1', false);
    m.beginTurn();
    expect(
      m.map(ev('session.error', { errorType: 'query', message: 'Model "claude-haiku-4.5" is not available.' })),
    ).toEqual([
      {
        type: 'error',
        code: 'modelNotFound',
        message: 'Model "claude-haiku-4.5" is not available. Pick another model in the header.',
        retryable: true,
      },
    ]);
    expect(m.map(ev('session.idle', {}))).toEqual([]);
  });

  it('skips tool-only steps and keeps commentary messages', () => {
    const m = new CopilotEventMapper('s1', false);
    m.beginTurn();
    const out = run(m, [
      ev('assistant.message', { messageId: 'c1', content: 'Reading the file.', phase: 'commentary' }),
      ev('assistant.message', { messageId: 't1', content: '', toolRequests: [{ toolCallId: 'x', name: 'view' }] }),
      ev('tool.execution_start', { toolCallId: 'x', toolName: 'view' }),
      ev('assistant.reasoning_delta', { reasoningId: 'r1', deltaContent: 'think' }),
      ev('assistant.message', { messageId: 'f1', content: 'Done.' }),
      ev('session.idle', {}),
    ]);
    expect(out).toEqual([
      { type: 'message', messageId: 'c1', text: 'Reading the file.' },
      { type: 'toolCall', callId: 'x', tool: 'view', kind: 'read', title: 'view', input: {} },
      { type: 'reasoningDelta', messageId: 'r1', text: 'think' },
      { type: 'message', messageId: 'f1', text: 'Done.' },
      { type: 'done', reason: 'completed', text: 'Done.' },
    ]);
  });

  it('drops assistant text outside a turn (e.g. replayed on resume)', () => {
    const m = new CopilotEventMapper('s1', true);
    expect(run(m, [delta('old', 'x'), ev('assistant.message', { messageId: 'old', content: 'x' })])).toEqual([]);
    expect(m.map(ev('session.idle', {}))).toEqual([]);
  });

  it('ends a turn from outside: send failure and abort timeout', () => {
    const m = new CopilotEventMapper('s1', false);
    m.beginTurn();
    m.map(delta('m', 'part'));
    expect(m.endTurn({ aborted: true })).toEqual([
      { type: 'message', messageId: 'm', text: 'part' },
      { type: 'done', reason: 'aborted', text: 'part' },
    ]);
    expect(m.endTurn({ aborted: true })).toEqual([]);
    m.beginTurn();
    expect(m.endTurn({ error: { message: 'connect ECONNREFUSED' } })[0]).toMatchObject({
      type: 'error',
      code: 'network',
    });
  });

  it('maps session.warning to a warning notice', () => {
    const m = new CopilotEventMapper('s1', false);
    expect(m.map(ev('session.warning', { warningType: 'quota', message: 'Almost out.' }))).toEqual([
      { type: 'notice', level: 'warning', code: 'quota', text: 'Almost out.' },
    ]);
  });
});

describe('mapSdkError', () => {
  it('classifies by errorType, status code and message', () => {
    expect(mapSdkError({ errorType: 'authentication', errorCode: 'no_account', message: 'x' }).code).toBe('auth');
    expect(mapSdkError({ errorType: 'quota', message: 'x' })).toMatchObject({ code: 'billing', retryable: false });
    expect(mapSdkError({ errorType: 'rate_limit', message: 'x' })).toMatchObject({
      code: 'rateLimit',
      retryable: true,
    });
    expect(mapSdkError({ statusCode: 401, errorType: 'query', message: 'x' }).code).toBe('auth');
    expect(mapSdkError({ errorType: 'query', message: 'boom' })).toEqual({
      code: 'unknown',
      message: 'Copilot request failed. boom',
      retryable: true,
    });
    expect(mapSdkError({}).message).toBe('Copilot request failed. Copilot reported an error.');
  });

  describe('tools and file edits (S-36)', () => {
    const file = path.resolve('/work/repo/src/a.ts');

    it('maps a shell call by its shape, live output and the result with exit code', () => {
      const m = new CopilotEventMapper('s1', false);
      m.beginTurn();
      const out = run(m, [
        ev('tool.execution_start', {
          toolCallId: 'c1',
          toolName: 'powershell',
          arguments: { command: 'git status --short', description: 'Show status' },
          shellToolInfo: { possiblePaths: [], hasWriteFileRedirection: false },
        }),
        ev('tool.shell_output', { toolCallId: 'c1', text: ' M a.ts\n', sequence: 0 }),
        ev('tool.shell_output', { toolCallId: 'c1', text: 'oops', stream: 'stderr', sequence: 1 }),
        ev('tool.execution_partial_result', { toolCallId: 'c1', partialOutput: ' M a.ts' }),
        ev('tool.execution_complete', {
          toolCallId: 'c1',
          success: true,
          result: { content: ' M a.ts', detailedContent: ' M a.ts\n<exited with exit code 0>' },
          shellExecution: { exitCode: 0 },
        }),
      ]);
      expect(out).toEqual([
        {
          type: 'toolCall',
          callId: 'c1',
          tool: 'powershell',
          kind: 'shell',
          title: 'Show status',
          input: { command: 'git status --short', description: 'Show status' },
        },
        { type: 'toolOutput', callId: 'c1', stream: 'stdout', text: ' M a.ts\n' },
        { type: 'toolOutput', callId: 'c1', stream: 'stderr', text: 'oops' },
        { type: 'toolResult', callId: 'c1', ok: true, output: ' M a.ts\n<exited with exit code 0>', exitCode: 0 },
      ]);
    });

    it('takes the kind from the permission request before the tool name; MCP by its server', () => {
      const m = new CopilotEventMapper('s1', false);
      m.beginTurn();
      m.noteRequestKind('c2', 'edit');
      const [a] = m.map(ev('tool.execution_start', { toolCallId: 'c2', toolName: 'some_new_writer' }));
      expect(a).toMatchObject({ type: 'toolCall', kind: 'edit' });
      const [b] = m.map(
        ev('tool.execution_start', { toolCallId: 'c3', toolName: 'view', mcpServerName: 'github', mcpToolName: 'x' }),
      );
      expect(b).toMatchObject({ kind: 'mcp' });
      const [c] = m.map(ev('tool.execution_start', { toolCallId: 'c4', toolName: 'unknown', readOnly: true }));
      expect(c).toMatchObject({ kind: 'read' });
    });

    it('a denied call ends with the SDK error message', () => {
      const m = new CopilotEventMapper('s1', false);
      m.beginTurn();
      const out = m.map(
        ev('tool.execution_complete', {
          toolCallId: 'c1',
          success: false,
          error: { message: 'The user rejected this tool call. User feedback: no' },
        }),
      );
      expect(out).toEqual([
        {
          type: 'toolResult',
          callId: 'c1',
          ok: false,
          output: '',
          error: 'The user rejected this tool call. User feedback: no',
        },
      ]);
    });

    it('a write reported beforehand: the applied edit carries the planned before-content', () => {
      const m = new CopilotEventMapper('s1', false);
      m.beginTurn();
      m.noteProposed('w1', [{ path: file, before: 'old\n', after: 'new\n' }]);
      const out = run(m, [
        ev('tool.execution_start', { toolCallId: 'w1', toolName: 'apply_patch', arguments: {} }),
        ev('tool.execution_complete', {
          toolCallId: 'w1',
          success: true,
          result: { content: 'Modified 1 file(s)', detailedContent: '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n' },
          fileEdits: [{ path: file, kind: 'edit' }],
        }),
      ]);
      expect(out.at(-1)).toEqual({
        type: 'fileEdit',
        callId: 'w1',
        path: file,
        op: 'edit',
        phase: 'applied',
        before: 'old\n',
        after: 'new\n',
      });
    });

    it('a write reported only afterwards: no before-content (git HEAD baseline), the tool diff kept', () => {
      const m = new CopilotEventMapper('s1', false);
      m.beginTurn();
      const diff = '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
      const out = m.map(
        ev('tool.execution_complete', {
          toolCallId: 'w2',
          success: true,
          result: { content: 'ok', detailedContent: diff },
          fileEdits: [
            { path: file, kind: 'edit' },
            { path: 'relative/ignored.ts', kind: 'edit' },
          ],
        }),
      );
      expect(out.slice(1)).toEqual([
        { type: 'fileEdit', callId: 'w2', path: file, op: 'edit', phase: 'applied', diff },
      ]);
    });

    it('falls back to the approved plan when the SDK reports no fileEdits; creates keep no before', () => {
      const m = new CopilotEventMapper('s1', false);
      m.beginTurn();
      const n = path.resolve('/work/repo/new.ts');
      m.noteProposed('w3', [{ path: n, after: 'x' }]);
      const out = m.map(ev('tool.execution_complete', { toolCallId: 'w3', success: true, result: { content: '' } }));
      expect(out.slice(1)).toEqual([
        { type: 'fileEdit', callId: 'w3', path: n, op: 'create', phase: 'applied', after: 'x' },
      ]);
      // A failed call with a plan and no fileEdits reports nothing.
      m.noteProposed('w4', [{ path: n, before: 'x', after: 'y' }]);
      expect(m.map(ev('tool.execution_complete', { toolCallId: 'w4', success: false })).slice(1)).toEqual([]);
    });

    it('drops tool events outside a turn', () => {
      const m = new CopilotEventMapper('s1', true);
      expect(m.map(ev('tool.execution_start', { toolCallId: 'old', toolName: 'view' }))).toEqual([]);
    });
  });
});
