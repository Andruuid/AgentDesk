// vscode.lm tool loop (S-22). No vscode import: the model is reached
// through `LmRequest` (lmProvider.ts adapts it to `sendRequest` with
// `LanguageModelChatTool` definitions, `LanguageModelToolCallPart` /
// `LanguageModelToolResultPart`), so the loop is unit-tested with a fake.
//
// One iteration = one model request. Text parts stream as `textDelta` and
// end as one `message` per iteration (message ids `<turn>:a`, `<turn>:a2`,
// …), so text before and after tool calls shows in order. Each tool call is
// reported as `toolCall` → `toolResult` (full output, for the transcript);
// the model gets the output truncated to 64 KB. Tools run one after the
// other (a permission prompt waits for the user). After 15 iterations the
// loop stops with a notice and `maxTurns`, without running the last
// iteration's tool calls (no request is left to report them).

import type { PermissionBroker } from '../../core/agent/permissionBroker';
import type { AgentEvent, ToolKind } from '../types';
import type { ChatTurn } from './lmMessages';

export const MAX_ITERATIONS = 15;
export const MAX_MODEL_OUTPUT_BYTES = 64 * 1024;

/** A tool as the model sees it (= `vscode.LanguageModelChatTool`). */
export interface LmToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LmToolCall {
  callId: string;
  name: string;
  input: unknown;
}

/** One part of a model response (`LanguageModelTextPart` / `LanguageModelToolCallPart`). */
export type LmResponsePart = { type: 'text'; text: string } | ({ type: 'toolCall' } & LmToolCall);

/** The conversation of one turn, as sent with each request (after the system context). */
export type LoopMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls?: LmToolCall[] }
  /** A user message of `LanguageModelToolResultPart`s. */
  | { role: 'toolResults'; results: { callId: string; text: string }[] };

export type LmRequest = (
  messages: readonly LoopMessage[],
  tools: readonly LmToolDef[],
  signal: AbortSignal,
) => AsyncIterable<LmResponsePart>;

export interface ToolContext {
  callId: string;
  signal: AbortSignal;
  permissions: PermissionBroker;
  emit(e: AgentEvent): void;
}

export interface ToolOutcome {
  ok: boolean;
  /** Full output (kept in the transcript; truncated for the model). */
  output: string;
  error?: string;
}

export interface LoopTool {
  readonly def: LmToolDef;
  readonly kind: ToolKind;
  /** Short title for the collapsed entry, e.g. "Read src/checkout.ts". */
  title(input: unknown): string;
  /** Never needs to throw: a thrown error becomes a failed result. */
  run(input: unknown, ctx: ToolContext): Promise<ToolOutcome>;
}

export interface ToolLoopOptions {
  request: LmRequest;
  history: readonly ChatTurn[];
  prompt: string;
  tools: readonly LoopTool[];
  turnId: string;
  signal: AbortSignal;
  emit(e: AgentEvent): void;
  permissions: PermissionBroker;
  maxIterations?: number;
  maxOutputBytes?: number;
}

export interface ToolLoopResult {
  reason: 'completed' | 'aborted' | 'maxTurns';
  /** All assistant text of the turn, joined (kept as the turn's history). */
  text: string;
}

export async function runToolLoop(o: ToolLoopOptions): Promise<ToolLoopResult> {
  const max = o.maxIterations ?? MAX_ITERATIONS;
  const maxBytes = o.maxOutputBytes ?? MAX_MODEL_OUTPUT_BYTES;
  const byName = new Map(o.tools.map((t) => [t.def.name, t]));
  const defs = o.tools.map((t) => t.def);
  const messages: LoopMessage[] = [
    ...o.history.filter((t) => t.text).map((t): LoopMessage => ({ role: t.role, text: t.text })),
    { role: 'user', text: o.prompt },
  ];
  const texts: string[] = [];
  const result = (reason: ToolLoopResult['reason']): ToolLoopResult => ({ reason, text: texts.join('\n\n') });

  for (let step = 0; ; step++) {
    if (o.signal.aborted) return result('aborted');
    const messageId = step === 0 ? `${o.turnId}:a` : `${o.turnId}:a${step + 1}`;
    let text = '';
    const calls: LmToolCall[] = [];
    try {
      for await (const part of o.request(messages, defs, o.signal)) {
        if (o.signal.aborted) break;
        if (part.type === 'text') {
          if (!part.text) continue;
          text += part.text;
          o.emit({ type: 'textDelta', messageId, text: part.text });
        } else {
          calls.push({ callId: part.callId, name: part.name, input: part.input });
        }
      }
    } catch (err) {
      if (text) {
        texts.push(text);
        o.emit({ type: 'message', messageId, text });
      }
      if (o.signal.aborted) return result('aborted');
      throw err;
    }
    if (text) {
      texts.push(text);
      o.emit({ type: 'message', messageId, text });
    }
    if (o.signal.aborted) return result('aborted');
    if (!calls.length) return result('completed');
    if (step + 1 >= max) {
      o.emit({
        type: 'notice',
        level: 'warning',
        code: 'maxTurns',
        text: `Stopped after ${max} tool steps. Send a message to let the agent continue.`,
      });
      return result('maxTurns');
    }

    messages.push({ role: 'assistant', text, toolCalls: calls });
    const results: { callId: string; text: string }[] = [];
    for (const call of calls) {
      const outcome = o.signal.aborted
        ? { ok: false, output: 'cancelled: the user stopped the turn' }
        : await runOne(byName.get(call.name), call, o);
      results.push({ callId: call.callId, text: truncateForModel(outcome.output, maxBytes) });
    }
    messages.push({ role: 'toolResults', results });
  }
}

async function runOne(tool: LoopTool | undefined, call: LmToolCall, o: ToolLoopOptions): Promise<ToolOutcome> {
  const { callId } = call;
  let title = call.name;
  try {
    if (tool) title = tool.title(call.input) || call.name;
  } catch {
    // Keep the tool name.
  }
  o.emit({ type: 'toolCall', callId, tool: call.name, kind: tool?.kind ?? 'other', title, input: call.input });
  let outcome: ToolOutcome;
  if (!tool) {
    const names = o.tools.map((t) => t.def.name).join(', ');
    outcome = { ok: false, output: `error: unknown tool "${call.name}". Available tools: ${names}.` };
  } else {
    try {
      outcome = await tool.run(call.input, { callId, signal: o.signal, permissions: o.permissions, emit: o.emit });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      outcome = { ok: false, output: `error: ${message}`, error: message };
    }
  }
  o.emit({
    type: 'toolResult',
    callId,
    ok: outcome.ok,
    output: outcome.output,
    ...(outcome.error ? { error: outcome.error } : {}),
  });
  return outcome;
}

/** `text` cut to `maxBytes` of UTF-8 (on a character boundary), with a note saying so. */
export function truncateForModel(text: string, maxBytes: number = MAX_MODEL_OUTPUT_BYTES): string {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= maxBytes) return text;
  let cut = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  if (cut.endsWith('�')) cut = cut.slice(0, -1);
  return `${cut}\n\n[Output truncated: ${maxBytes.toLocaleString('en-US')} of ${bytes.toLocaleString('en-US')} bytes shown. Ask for a smaller part, e.g. a line range.]`;
}
