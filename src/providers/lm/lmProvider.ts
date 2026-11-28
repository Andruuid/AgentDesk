// Copilot chat through vscode.lm (S-18): the first real provider. The
// session logic is in lmSession.ts (vscode-free); this file adapts it to
// vscode.lm.selectChatModels / sendRequest. Stop cancels the request's
// CancellationToken. S-19: resume takes the saved turns (vscode.lm keeps
// no session of its own), and `ask` answers one-shot requests (auto-titles).
// S-22: sessions get the agent tools (read_file, list_files, search_text,
// propose_edit) limited to cwd + extraReadDirs; `request` sends them with
// `sendRequest` and maps tool-call / tool-result parts; approved edits are
// applied with `workspace.applyEdit` (undoable) and saved; S-23: a file
// open with unsaved changes gets the edit but is not saved (proposeEdit.ts).

import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { PathPolicy } from '../../core/agent/pathPolicy';
import { pathKey } from '../../core/vault/sessionRepo';
import type { AgentProvider, AgentSession, AskOptions, ModelInfo, StartSessionOptions } from '../types';
import { type ChatTurn, type LmMessageFactory, NO_MODEL_MESSAGE, toLmMessages } from './lmMessages';
import { type LmModelPort, type LmPort, LmSession } from './lmSession';
import type { LmResponsePart, LmToolDef, LoopMessage, LoopTool } from './toolLoop';
import { type EditApplier, proposeEditTool } from './tools/proposeEdit';
import { readOnlyTools, toolPreamble } from './tools/readOnlyTools';

const VENDOR = 'copilot';
const JUSTIFICATION = 'AgentDesk sends your chat messages and their earlier turns to the Copilot model you chat with.';

const factory: LmMessageFactory<vscode.LanguageModelChatMessage> = {
  user: (text) => vscode.LanguageModelChatMessage.User(text),
  assistant: (text) => vscode.LanguageModelChatMessage.Assistant(text),
};

export class LmProvider implements AgentProvider {
  readonly id = 'copilot' as const;
  readonly label = 'Copilot (VS Code LM)';
  private readonly port: LmPort = { selectModel: (preferred) => selectModel(preferred) };

  async isAvailable(): Promise<boolean> {
    try {
      return (await vscode.lm.selectChatModels({ vendor: VENDOR })).length > 0;
    } catch {
      return false;
    }
  }

  async startSession(opts: StartSessionOptions): Promise<AgentSession> {
    const session = new LmSession(randomUUID(), this.port, withTools(opts), opts.model, [], sessionTools(opts));
    if (opts.mode) session.setMode(opts.mode);
    return session;
  }

  async resumeSession(sessionId: string, opts: StartSessionOptions): Promise<AgentSession> {
    // vscode.lm keeps no session: the saved turns are resent with every request.
    const session = new LmSession(
      sessionId,
      this.port,
      withTools(opts),
      opts.model,
      opts.history ?? [],
      sessionTools(opts),
    );
    if (opts.mode) session.setMode(opts.mode);
    return session;
  }

  /** S-20 model picker: the Copilot chat models, in vscode.lm's order (its first is the default). */
  async listModels(): Promise<ModelInfo[]> {
    const models = await vscode.lm.selectChatModels({ vendor: VENDOR });
    return models.map((m) => ({ id: m.id, label: m.name || m.family || m.id, family: m.family }));
  }

  async ask(prompt: string, opts: AskOptions = {}): Promise<string> {
    const model = await selectModel(opts.model);
    if (!model) throw new Error(NO_MODEL_MESSAGE);
    let out = '';
    for await (const chunk of model.stream('', [], prompt, opts.signal ?? new AbortController().signal)) out += chunk;
    return out;
  }
}

function sessionTools(opts: StartSessionOptions): LoopTool[] {
  const policy = new PathPolicy({ readRoots: [opts.cwd, ...opts.extraReadDirs], writeRoots: [opts.cwd] });
  return [...readOnlyTools(policy), proposeEditTool(policy, workspaceApplier)];
}

function withTools(opts: StartSessionOptions): string {
  const preamble = toolPreamble(opts.cwd, opts.extraReadDirs);
  return opts.systemContext.trim() ? `${opts.systemContext}\n\n${preamble}` : preamble;
}

/**
 * Applies an approved edit through a WorkspaceEdit (undoable) and saves it,
 * so the next read sees it. A document that was dirty before the edit is not
 * saved (its unsaved changes are the user's); reads use the editor text.
 */
const workspaceApplier: EditApplier = {
  async read(p) {
    const key = pathKey(p);
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && pathKey(d.uri.fsPath) === key);
    return doc?.getText();
  },
  async apply(e) {
    const uri = vscode.Uri.file(e.path);
    const edit = new vscode.WorkspaceEdit();
    if (e.op === 'create') {
      edit.createFile(uri, { overwrite: false, contents: new TextEncoder().encode(e.after) });
      if (!(await vscode.workspace.applyEdit(edit))) throw new Error(`VS Code did not create ${e.path}.`);
      return { saved: true };
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    const wasDirty = doc.isDirty;
    edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), e.after);
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error(`VS Code did not apply the edit to ${e.path}.`);
    if (wasDirty) return { saved: false };
    if (!(await doc.save())) throw new Error(`The edit to ${e.path} was applied but could not be saved.`);
    return { saved: true };
  },
};

async function selectModel(preferred?: string): Promise<LmModelPort | undefined> {
  const models = await vscode.lm.selectChatModels({ vendor: VENDOR });
  const model = (preferred && models.find((m) => m.id === preferred || m.family === preferred)) || models[0];
  return model ? adapt(model) : undefined;
}

function adapt(model: vscode.LanguageModelChat): LmModelPort {
  return {
    id: model.id,
    maxInputTokens: model.maxInputTokens > 0 ? model.maxInputTokens : undefined,
    countTokens: async (text: string) => model.countTokens(text),
    stream: (systemContext: string, history: readonly ChatTurn[], prompt: string, signal: AbortSignal) =>
      streamText(model, toLmMessages(factory, systemContext, history, prompt), signal),
    request: (systemContext, messages, tools, signal) =>
      streamParts(model, toToolMessages(systemContext, messages), tools, signal),
  };
}

function toToolMessages(systemContext: string, messages: readonly LoopMessage[]): vscode.LanguageModelChatMessage[] {
  const out: vscode.LanguageModelChatMessage[] = [];
  if (systemContext.trim()) out.push(vscode.LanguageModelChatMessage.User(systemContext));
  for (const m of messages) {
    if (m.role === 'user') out.push(vscode.LanguageModelChatMessage.User(m.text));
    else if (m.role === 'assistant') {
      const parts: (vscode.LanguageModelTextPart | vscode.LanguageModelToolCallPart)[] = [];
      if (m.text) parts.push(new vscode.LanguageModelTextPart(m.text));
      for (const c of m.toolCalls ?? []) {
        parts.push(new vscode.LanguageModelToolCallPart(c.callId, c.name, toObject(c.input)));
      }
      if (parts.length) out.push(vscode.LanguageModelChatMessage.Assistant(parts));
    } else {
      out.push(
        vscode.LanguageModelChatMessage.User(
          m.results.map(
            (r) => new vscode.LanguageModelToolResultPart(r.callId, [new vscode.LanguageModelTextPart(r.text)]),
          ),
        ),
      );
    }
  }
  return out;
}

function toObject(input: unknown): object {
  return typeof input === 'object' && input !== null ? input : {};
}

async function* streamParts(
  model: vscode.LanguageModelChat,
  messages: vscode.LanguageModelChatMessage[],
  tools: readonly LmToolDef[],
  signal: AbortSignal,
): AsyncIterable<LmResponsePart> {
  const cts = new vscode.CancellationTokenSource();
  const onAbort = (): void => cts.cancel();
  signal.addEventListener('abort', onAbort);
  try {
    if (signal.aborted) return;
    const response = await model.sendRequest(
      messages,
      {
        justification: JUSTIFICATION,
        tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        toolMode: vscode.LanguageModelChatToolMode.Auto,
      },
      cts.token,
    );
    for await (const part of response.stream) {
      if (signal.aborted) return;
      if (part instanceof vscode.LanguageModelTextPart) yield { type: 'text', text: part.value };
      else if (part instanceof vscode.LanguageModelToolCallPart) {
        yield { type: 'toolCall', callId: part.callId, name: part.name, input: part.input };
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    cts.dispose();
  }
}

async function* streamText(
  model: vscode.LanguageModelChat,
  messages: vscode.LanguageModelChatMessage[],
  signal: AbortSignal,
): AsyncIterable<string> {
  const cts = new vscode.CancellationTokenSource();
  const onAbort = (): void => cts.cancel();
  signal.addEventListener('abort', onAbort);
  try {
    if (signal.aborted) return;
    const response = await model.sendRequest(messages, { justification: JUSTIFICATION }, cts.token);
    for await (const chunk of response.text) {
      if (signal.aborted) return;
      yield chunk;
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    cts.dispose();
  }
}
