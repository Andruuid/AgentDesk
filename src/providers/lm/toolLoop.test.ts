// The tool loop with a fake model port (no real Copilot model in tests).

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PathPolicy } from '../../core/agent/pathPolicy';
import { StatusMachine } from '../../core/session/statusMachine';
import type { AgentEvent } from '../types';
import type { LmModelPort, LmPort } from './lmSession';
import { LmSession } from './lmSession';
import { type LmResponsePart, type LoopMessage, type LoopTool, MAX_ITERATIONS, truncateForModel } from './toolLoop';
import { DENIED_OUTPUT, type EditApplier, proposeEditTool } from './tools/proposeEdit';
import { readOnlyTools } from './tools/readOnlyTools';

let repo: string;

beforeEach(async () => {
  repo = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-loop-')));
  await fs.writeFile(path.join(repo, 'checkout.ts'), 'export const total = (a: number) => a * 1.2;\n');
});

afterEach(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

type Script = (messages: readonly LoopMessage[], step: number) => LmResponsePart[];

function fakeModel(script: Script): { port: LmPort; requests: LoopMessage[][] } {
  const requests: LoopMessage[][] = [];
  const model: LmModelPort = {
    id: 'fake-model',
    async *stream() {
      yield 'no tools';
    },
    async *request(_system, messages) {
      requests.push(messages.map((m) => structuredClone(m)));
      for (const part of script(messages, requests.length - 1)) yield part;
    },
  };
  return { port: { selectModel: async () => model }, requests };
}

const diskApplier: EditApplier = {
  apply: async (e) => {
    await fs.writeFile(e.path, e.after);
    return { saved: true };
  },
};

function tools(applier: EditApplier = diskApplier): LoopTool[] {
  const policy = new PathPolicy({ readRoots: [repo], writeRoots: [repo] });
  return [...readOnlyTools(policy), proposeEditTool(policy, applier)];
}

function record(s: LmSession): AgentEvent[] {
  const events: AgentEvent[] = [];
  s.events((e) => events.push(e));
  return events;
}

const lastToolResult = (messages: readonly LoopMessage[]): string | undefined => {
  const last = messages.at(-1);
  return last?.role === 'toolResults' ? last.results[0]?.text : undefined;
};

describe('tool loop', () => {
  it('runs read_file, shows a tool entry and answers with the file', async () => {
    const { port, requests } = fakeModel((messages, step) =>
      step === 0
        ? [
            { type: 'text', text: 'Let me look.' },
            { type: 'toolCall', callId: 'c1', name: 'read_file', input: { path: 'checkout.ts' } },
          ]
        : [{ type: 'text', text: `It computes: ${lastToolResult(messages)}` }],
    );
    const s = new LmSession('s1', port, 'ctx', undefined, [], tools());
    const events = record(s);
    await s.send('what does checkout.ts do?');
    expect(events.find((e) => e.type === 'toolCall')).toMatchObject({
      callId: 'c1',
      tool: 'read_file',
      kind: 'read',
      title: 'Read checkout.ts',
    });
    expect(events.find((e) => e.type === 'toolResult')).toMatchObject({ callId: 'c1', ok: true });
    const messages = events.filter((e) => e.type === 'message').map((e) => (e as { text: string }).text);
    expect(messages).toEqual(['Let me look.', expect.stringContaining('a * 1.2')]);
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'completed' });
    // The second request carries the assistant tool call and the tool result.
    expect(requests[1]!.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResults']);
  });

  it('returns "denied" for paths outside the roots', async () => {
    const { port } = fakeModel((messages, step) =>
      step === 0
        ? [{ type: 'toolCall', callId: 'c1', name: 'read_file', input: { path: '../outside.txt' } }]
        : [{ type: 'text', text: String(lastToolResult(messages)) }],
    );
    const s = new LmSession('s1', port, '', undefined, [], tools());
    const events = record(s);
    await s.send('read it');
    const result = events.find((e) => e.type === 'toolResult');
    expect(result).toMatchObject({ ok: false, output: expect.stringMatching(/^denied/) });
  });

  it(`stops after ${MAX_ITERATIONS} iterations of a model that keeps calling tools`, async () => {
    const { port, requests } = fakeModel((_m, step) => [
      { type: 'toolCall', callId: `c${step}`, name: 'list_files', input: {} },
    ]);
    const s = new LmSession('s1', port, '', undefined, [], tools());
    const events = record(s);
    await s.send('loop');
    expect(requests).toHaveLength(MAX_ITERATIONS);
    expect(events.filter((e) => e.type === 'toolCall')).toHaveLength(MAX_ITERATIONS - 1);
    expect(events.find((e) => e.type === 'notice')).toMatchObject({ code: 'maxTurns' });
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'maxTurns' });
  });

  it('truncates outputs over 64 KB for the model but reports the full output', async () => {
    const big = 'x'.repeat(100 * 1024);
    await fs.writeFile(path.join(repo, 'big.txt'), big);
    const { port, requests } = fakeModel((_m, step) =>
      step === 0
        ? [{ type: 'toolCall', callId: 'c1', name: 'read_file', input: { path: 'big.txt' } }]
        : [{ type: 'text', text: 'ok' }],
    );
    const s = new LmSession('s1', port, '', undefined, [], tools());
    const events = record(s);
    await s.send('read big');
    expect(events.find((e) => e.type === 'toolResult')).toMatchObject({ output: big });
    const sent = lastToolResult(requests[1]!)!;
    expect(sent.length).toBeLessThan(big.length);
    expect(sent).toContain('[Output truncated: 65,536 of 102,400 bytes shown.');
    expect(truncateForModel('é'.repeat(10), 5)).toMatch(/^éé\n/);
  });
});

describe('propose_edit', () => {
  const editScript =
    (input: object): Script =>
    (messages, step) =>
      step % 2 === 0
        ? [{ type: 'toolCall', callId: `c${step}`, name: 'propose_edit', input }]
        : [{ type: 'text', text: String(lastToolResult(messages)) }];

  /** Sends and answers each permission prompt with `answer`; returns the events. */
  async function run(s: LmSession, prompt: string, answer?: 'allow' | 'deny' | 'allowAlways'): Promise<AgentEvent[]> {
    const events: AgentEvent[] = [];
    const sub = s.events((e) => {
      events.push(e);
      if (e.type === 'permission' && answer) queueMicrotask(() => s.respond(e.requestId, answer));
    });
    await s.send(prompt);
    sub.dispose();
    return events;
  }

  it('Approve applies the edit and reports it; Deny returns "denied" and changes nothing', async () => {
    const apply = vi.fn(diskApplier.apply);
    const { port } = fakeModel(editScript({ path: 'checkout.ts', search: '1.2', replace: '1.19' }));
    const s = new LmSession('s1', port, '', undefined, [], tools({ apply }));

    const denied = await run(s, 'change the rate', 'deny');
    expect(denied.find((e) => e.type === 'permission')).toMatchObject({
      kind: 'edit',
      title: 'Edit checkout.ts',
      canAlwaysAllow: true,
      diff: expect.stringContaining('+export const total = (a: number) => a * 1.19;'),
    });
    expect(denied.find((e) => e.type === 'toolResult')).toMatchObject({ ok: false, output: DENIED_OUTPUT });
    expect(apply).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(repo, 'checkout.ts'), 'utf8')).toContain('1.2;');

    const approved = await run(s, 'change the rate', 'allow');
    expect(apply).toHaveBeenCalledOnce();
    expect(await fs.readFile(path.join(repo, 'checkout.ts'), 'utf8')).toContain('1.19;');
    expect(approved.find((e) => e.type === 'fileEdit')).toMatchObject({
      phase: 'applied',
      op: 'edit',
      path: path.join(repo, 'checkout.ts'),
      before: expect.stringContaining('1.2;'),
    });
  });

  it('"Always for this session" applies later edits without a prompt', async () => {
    let n = 0;
    const { port } = fakeModel((messages, step) =>
      step % 2 === 0
        ? [
            {
              type: 'toolCall',
              callId: `c${step}`,
              name: 'propose_edit',
              input: { path: `f${++n}.ts`, content: 'x\n' },
            },
          ]
        : [{ type: 'text', text: String(lastToolResult(messages)) }],
    );
    const s = new LmSession('s1', port, '', undefined, [], tools());
    const first = await run(s, 'create f1', 'allowAlways');
    expect(first.filter((e) => e.type === 'permission')).toHaveLength(1);
    const second = await run(s, 'create f2');
    expect(second.filter((e) => e.type === 'permission')).toHaveLength(0);
    expect(second.find((e) => e.type === 'permissionResolved')).toMatchObject({ by: 'rule', decision: 'allow' });
    expect(await fs.readFile(path.join(repo, 'f2.ts'), 'utf8')).toBe('x\n');
  });

  it('a pending prompt shows needs-input and resolves as denied when the panel closes', async () => {
    const { port } = fakeModel(editScript({ path: 'checkout.ts', content: 'gone\n' }));
    const s = new LmSession('s1', port, '', undefined, [], tools());
    const machine = new StatusMachine();
    const events: AgentEvent[] = [];
    let pending: (() => void) | undefined;
    const asked = new Promise<void>((resolve) => (pending = resolve));
    s.events((e) => {
      events.push(e);
      machine.apply(e);
      if (e.type === 'permission') pending!();
    });
    const turn = s.send('rewrite it');
    await asked;
    expect(machine.status).toBe('needs-input');
    await s.dispose();
    await turn;
    expect(events.find((e) => e.type === 'permissionResolved')).toMatchObject({ decision: 'deny' });
    expect(await fs.readFile(path.join(repo, 'checkout.ts'), 'utf8')).toContain('1.2;');
  });
});
