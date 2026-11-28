// S-37: the Claude Code session against a fake SDK `query()` that behaves
// like the S-00 recording (streaming input, interrupt -> error result + throw).
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentEvent, StartSessionOptions } from '../types';
import { CLAUDE_FALLBACK_MODELS, ClaudeCodeProvider, type ClaudeSdk } from './claudeProvider';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdesk-s37-')));
const cwd = path.join(root, 'repo');
const context = path.join(root, 'vault', 'context');
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(context, { recursive: true });
fs.writeFileSync(path.join(context, 'ticket.md'), 'ticket');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const opts: StartSessionOptions = { cwd, extraReadDirs: [context], systemContext: 'ctx', model: 'haiku' };

type Msg = Record<string, unknown>;
const base = { parent_tool_use_id: null, uuid: 'u' };

class FakeQuery {
  closed = false;
  interrupted = false;
  models: (string | undefined)[] = [];
  private wake: (() => void) | undefined;
  private readonly it: AsyncGenerator<Msg>;

  constructor(
    private readonly prompt: AsyncIterable<{ message: { content: string } }>,
    readonly options: Record<string, unknown>,
  ) {
    this.it = this.run();
  }

  private get sid(): string {
    return String(this.options.resume ?? this.options.sessionId);
  }

  private async *run(): AsyncGenerator<Msg> {
    for await (const u of this.prompt) {
      const text = u.message.content;
      yield { ...base, session_id: this.sid, type: 'system', subtype: 'init', model: 'claude-haiku-4-5-20251001' };
      yield {
        ...base,
        session_id: this.sid,
        type: 'stream_event',
        event: { type: 'message_start', message: { id: 'm1' } },
      };
      yield {
        ...base,
        session_id: this.sid,
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      };
      yield {
        ...base,
        session_id: this.sid,
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '1 2 3' } },
      };
      if (text === 'slow') {
        await new Promise<void>((r) => (this.wake = r));
        if (this.closed) return;
        yield {
          ...base,
          session_id: this.sid,
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          terminal_reason: 'aborted_streaming',
        };
        throw new Error('Claude Code returned an error result: [Request interrupted by user]');
      }
      yield {
        ...base,
        session_id: this.sid,
        type: 'assistant',
        message: { id: 'm1', content: [{ type: 'text', text: `echo ${text}` }] },
      };
      yield {
        ...base,
        session_id: this.sid,
        type: 'result',
        subtype: 'success',
        is_error: false,
        total_cost_usd: 0.001,
        usage: {},
      };
    }
  }

  async interrupt() {
    this.interrupted = true;
    this.wake?.();
    return { still_queued: [] };
  }

  close() {
    this.closed = true;
    this.wake?.();
    void this.it.return(undefined);
  }

  async setModel(model?: string) {
    this.models.push(model);
  }

  [Symbol.asyncIterator]() {
    return this.it;
  }
}

/** The model list probe's query: `supportedModels()` only (no `canUseTool`). */
class FakeProbe {
  closed = false;
  constructor(
    readonly options: Record<string, unknown>,
    private readonly answer: () => Promise<unknown[]>,
  ) {}
  supportedModels() {
    return this.answer();
  }
  close() {
    this.closed = true;
  }
}

export const CLI_MODELS = [
  {
    value: 'default',
    resolvedModel: 'claude-sonnet-5',
    displayName: 'Default (recommended)',
    description: 'Sonnet 5 · Efficient for routine tasks',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    value: 'opus',
    resolvedModel: 'claude-opus-5',
    displayName: 'Opus',
    description: 'Opus 5 · Best for everyday, complex tasks',
    supportsEffort: true,
    supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    value: 'haiku',
    resolvedModel: 'claude-haiku-4-5-20251001',
    displayName: 'Haiku',
    description: 'Haiku 4.5 · Fastest for quick answers',
  },
];

function fakeSdk(answer: () => Promise<unknown[]> = async () => CLI_MODELS) {
  const queries: FakeQuery[] = [];
  const probes: FakeProbe[] = [];
  const sdk = {
    query: ({ prompt, options }: { prompt: never; options: Record<string, unknown> }) => {
      if (!options.canUseTool) {
        const probe = new FakeProbe(options, answer);
        probes.push(probe);
        return probe;
      }
      const q = new FakeQuery(prompt, options);
      queries.push(q);
      return q;
    },
  } as unknown as ClaudeSdk;
  return { sdk, queries, probes };
}

const OK = { ok: true as const, executable: 'C:\\claude.exe', version: '2.1.273' };

function provider(sdk: ClaudeSdk, check = async () => OK as never) {
  const logs: string[] = [];
  const p = new ClaudeCodeProvider({
    load: async () => sdk,
    check,
    log: { info: (m) => logs.push(`info ${m}`), warn: (m) => logs.push(`warn ${m}`) },
  });
  return { p, logs };
}

describe('ClaudeCodeProvider', () => {
  it('is absent, with the reason logged, when the CLI check fails; checks are cached', async () => {
    let calls = 0;
    const { p, logs } = provider(fakeSdk().sdk, async () => {
      calls++;
      return { ok: false, reason: 'The `claude` CLI was not found on PATH.' } as never;
    });
    expect(await p.isAvailable()).toBe(false);
    expect(await p.isAvailable()).toBe(false);
    expect(calls).toBe(1);
    expect(p.unavailableReason()).toMatch(/not available: The `claude` CLI was not found/);
    expect(logs).toEqual(['warn Claude Code (Anthropic) is not available: The `claude` CLI was not found on PATH.']);
    await expect(p.startSession(opts)).rejects.toThrow(/not found/);
  });

  it('streams a turn on a preset session id, with the user CLI, model and context dirs', async () => {
    const { sdk, queries } = fakeSdk();
    const { p } = provider(sdk);
    expect(await p.isAvailable()).toBe(true);
    const s = await p.startSession(opts);
    expect(s.providerSessionId).toBe(s.sessionId);
    const events: AgentEvent[] = [];
    s.events((e) => events.push(e));
    await s.send('hi');
    const o = queries[0]!.options;
    expect(o).toMatchObject({
      sessionId: s.sessionId,
      pathToClaudeCodeExecutable: 'C:\\claude.exe',
      model: 'haiku',
      cwd,
      additionalDirectories: [context],
      includePartialMessages: true,
      settingSources: [],
    });
    expect(o.resume).toBeUndefined();
    expect(events.map((e) => e.type)).toEqual(['turnStart', 'session', 'textDelta', 'message', 'usage', 'done']);
    expect(events.find((e) => e.type === 'message')).toMatchObject({ text: 'echo hi' });
    expect(s.status).toBe('idle');
    // A second message goes into the same query (one CLI process).
    await s.send('again');
    expect(queries).toHaveLength(1);
    await p.dispose();
    expect(queries[0]!.closed).toBe(true);
  });

  it('Stop interrupts: done aborted (not error), the query is closed, the next message resumes', async () => {
    const { sdk, queries } = fakeSdk();
    const { p } = provider(sdk);
    const s = await p.startSession(opts);
    const events: AgentEvent[] = [];
    s.events((e) => events.push(e));
    const turn = s.send('slow');
    await new Promise((r) => setTimeout(r, 10));
    await s.abort();
    await turn;
    expect(queries[0]!.interrupted).toBe(true);
    expect(queries[0]!.closed).toBe(true);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'aborted', text: '1 2 3' });
    expect(events.find((e) => e.type === 'message')).toMatchObject({ text: '1 2 3' });
    await s.send('next');
    expect(queries).toHaveLength(2);
    expect(queries[1]!.options).toMatchObject({ resume: s.sessionId });
    expect(queries[1]!.options.sessionId).toBeUndefined();
    await s.dispose();
    expect(queries[1]!.closed).toBe(true);
  });

  it('a model picked mid-session is switched on the live query before the next message', async () => {
    const { sdk, queries } = fakeSdk();
    const { p } = provider(sdk);
    const s = await p.startSession({ ...opts, model: 'default' });
    await s.send('a');
    expect(queries[0]!.options.model).toBeUndefined();
    s.setModel!('opus');
    await s.send('b');
    expect(queries[0]!.models).toEqual(['opus']);
    await s.dispose();
  });

  it('dispose during a turn interrupts, ends the turn and closes the process', async () => {
    const { sdk, queries } = fakeSdk();
    const { p } = provider(sdk);
    const s = await p.startSession(opts);
    const events: AgentEvent[] = [];
    s.events((e) => events.push(e));
    const turn = s.send('slow');
    await new Promise((r) => setTimeout(r, 10));
    await p.dispose();
    await turn;
    expect(queries[0]!.closed).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'done', reason: 'aborted' });
    expect(await p.isAvailable()).toBe(false);
  });

  it('resumeSession resumes the stored providerSessionId', async () => {
    const { sdk, queries } = fakeSdk();
    const { p } = provider(sdk);
    const s = await p.resumeSession('ad-1', { ...opts, providerSessionId: 'claude-9' });
    expect(s.sessionId).toBe('ad-1');
    expect(s.providerSessionId).toBe('claude-9');
    await s.send('x');
    expect(queries[0]!.options).toMatchObject({ resume: 'claude-9' });
    await s.dispose();
  });

  it('lists the CLI models plus the current ones by id; one probe per CLI executable + version', async () => {
    const { sdk, queries, probes } = fakeSdk();
    const { p } = provider(sdk);
    const models = await p.listModels();
    expect(models.map((m) => m.id)).toEqual([
      'default',
      'opus',
      'haiku',
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
    ]);
    expect(models[1]).toMatchObject({ label: 'Opus (Opus 5)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
    await p.listModels();
    expect(probes).toHaveLength(1);
    expect(probes[0]!.closed).toBe(true);
    expect(probes[0]!.options).toMatchObject({ pathToClaudeCodeExecutable: OK.executable, settingSources: [] });
    expect(queries).toHaveLength(0);
    expect(p.modelsNote()).toMatch(/Your claude CLI 2\.1\.273 maps its aliases to older models; run `claude update`/);
  });

  it('a new CLI version is probed again', async () => {
    const { sdk, probes } = fakeSdk();
    let version = '2.1.273';
    const { p } = provider(sdk, async () => ({ ...OK, version }) as never);
    await p.listModels();
    version = '2.1.300';
    // The CLI check is cached for 10 minutes; a fresh provider sees the update.
    const { p: p2 } = provider(sdk, async () => ({ ...OK, version }) as never);
    await p2.listModels();
    expect(probes).toHaveLength(2);
  });

  it('falls back to the built-in list when the probe fails or times out, and closes the probe', async () => {
    const failing = fakeSdk(async () => {
      throw new Error('boom');
    });
    const a = provider(failing.sdk);
    const models = await a.p.listModels();
    expect(models.map((m) => m.id)).toEqual(CLAUDE_FALLBACK_MODELS.map((m) => m.id));
    expect(models.map((m) => m.id)).toContain('claude-opus-5-5');
    expect(a.logs.some((l) => /warn .*model list from the CLI failed \(boom\)/.test(l))).toBe(true);
    expect(failing.probes[0]!.closed).toBe(true);
    expect(a.p.modelsNote()).toBeUndefined();

    const hanging = fakeSdk(() => new Promise<never>(() => undefined));
    const b = new ClaudeCodeProvider({ load: async () => hanging.sdk, check: async () => OK, modelProbeTimeoutMs: 20 });
    expect((await b.listModels()).map((m) => m.id)).toEqual(CLAUDE_FALLBACK_MODELS.map((m) => m.id));
    expect(hanging.probes[0]!.closed).toBe(true);
  });

  it('the built-in list when the CLI is not usable (no probe)', async () => {
    const { sdk, probes } = fakeSdk();
    const { p } = provider(sdk, async () => ({ ok: false, reason: 'missing' }) as never);
    expect((await p.listModels()).map((m) => m.id)).toEqual(CLAUDE_FALLBACK_MODELS.map((m) => m.id));
    expect(probes).toHaveLength(0);
  });

  it("maps the chosen effort to the model's levels (none for a model without effort)", async () => {
    const { sdk, queries } = fakeSdk();
    const { p } = provider(sdk);
    await p.listModels();
    const s = await p.startSession({ ...opts, effort: 'max' });
    await s.send('x');
    expect(queries[0]!.options).not.toHaveProperty('effort');
    await s.dispose();
    const s2 = await p.startSession({ ...opts, model: 'opus', effort: 'max' });
    await s2.send('x');
    expect(queries[1]!.options).toMatchObject({ effort: 'max' });
    await s2.dispose();
  });
});
