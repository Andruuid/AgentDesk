// Test kit (S-38): a scripted fake of the Claude Agent SDK's `query()` in
// streaming-input mode. Each user message runs `script`, which yields SDK
// messages shaped like the S-00 recording and may call the query's
// `canUseTool` the way the CLI does (after the assistant's tool_use block).
// Used by the provider, resume and vault-safety tests; never by the extension.

import type { ClaudeSdk } from './claudeProvider';
import type { ClaudeSessionInfo } from './claudeResume';

export type Msg = Record<string, unknown>;
export type Script = (prompt: string, q: ScriptedQuery) => AsyncGenerator<Msg>;

export class ScriptedQuery {
  closed = false;
  interrupted = false;
  models: (string | undefined)[] = [];
  private readonly it: AsyncGenerator<Msg>;

  constructor(
    private readonly prompt: AsyncIterable<{ message: { content: string } }>,
    readonly options: Record<string, unknown>,
    private readonly script: Script,
  ) {
    this.it = this.run();
  }

  /** The session id the CLI would report. */
  get sid(): string {
    return String(this.options.resume ?? this.options.sessionId);
  }

  /** Calls the provider's `canUseTool` like the CLI. */
  canUseTool(toolName: string, input: Record<string, unknown>, toolUseID: string, extra: Record<string, unknown> = {}) {
    const fn = this.options.canUseTool as (
      n: string,
      i: Record<string, unknown>,
      o: Record<string, unknown>,
    ) => Promise<{ behavior: string; message?: string; updatedInput?: Record<string, unknown> }>;
    return fn(toolName, input, { signal: new AbortController().signal, toolUseID, suggestions: [], ...extra });
  }

  private async *run(): AsyncGenerator<Msg> {
    for await (const u of this.prompt) {
      if (this.closed) return;
      yield* this.script(u.message.content, this);
    }
  }

  async interrupt() {
    this.interrupted = true;
    return { still_queued: [] };
  }

  close() {
    this.closed = true;
    void this.it.return(undefined);
  }

  async setModel(model?: string) {
    this.models.push(model);
  }

  /** Modes sent with `setPermissionMode`. */
  permissionModes: string[] = [];

  async setPermissionMode(mode: string) {
    this.permissionModes.push(mode);
    return { mode };
  }

  /** Settings sent with `applyFlagSettings` (effort changes); `rejectFlags` makes it fail. */
  flags: Record<string, unknown>[] = [];
  rejectFlags = false;

  async applyFlagSettings(settings: Record<string, unknown>) {
    if (this.rejectFlags) throw new Error('flag settings refused');
    this.flags.push(settings);
  }

  [Symbol.asyncIterator]() {
    return this.it;
  }
}

export function scriptedSdk(script: Script, sessions?: Map<string, ClaudeSessionInfo>) {
  const queries: ScriptedQuery[] = [];
  const sdk = {
    query: ({ prompt, options }: { prompt: never; options: Record<string, unknown> }) => {
      const q = new ScriptedQuery(prompt, options, script);
      queries.push(q);
      return q;
    },
    ...(sessions
      ? {
          getSessionInfo: async (id: string, o?: { dir?: string }) => {
            const info = sessions.get(id);
            if (!info) return undefined;
            if (o?.dir && info.cwd?.toLowerCase() !== o.dir.toLowerCase()) return undefined;
            return info;
          },
        }
      : {}),
  } as unknown as ClaudeSdk;
  return { sdk, queries };
}

const base = { parent_tool_use_id: null, uuid: 'u' };

export const sdkMsg = {
  init: (q: ScriptedQuery): Msg => ({
    ...base,
    session_id: q.sid,
    type: 'system',
    subtype: 'init',
    model: 'claude-haiku-4-5-20251001',
  }),
  text: (q: ScriptedQuery, id: string, text: string): Msg => ({
    ...base,
    session_id: q.sid,
    type: 'assistant',
    message: { id, content: [{ type: 'text', text }] },
  }),
  toolUse: (q: ScriptedQuery, id: string, name: string, input: Record<string, unknown>): Msg => ({
    ...base,
    session_id: q.sid,
    type: 'assistant',
    message: { id: `msg_${id}`, content: [{ type: 'tool_use', id, name, input }] },
  }),
  toolResult: (q: ScriptedQuery, id: string, content: string, isError = false, structured?: unknown): Msg => ({
    ...base,
    session_id: q.sid,
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
    ...(structured !== undefined ? { tool_use_result: structured } : {}),
  }),
  result: (q: ScriptedQuery, extra: Msg = {}): Msg => ({
    ...base,
    session_id: q.sid,
    type: 'result',
    subtype: 'success',
    is_error: false,
    total_cost_usd: 0.001,
    usage: {},
    ...extra,
  }),
};

export const OK_CLI = { ok: true as const, executable: 'C:\\claude.exe', version: '2.1.273' };
