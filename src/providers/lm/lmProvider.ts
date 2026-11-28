// Copilot chat through vscode.lm (S-18): the first real provider. The
// session logic is in lmSession.ts (vscode-free); this file adapts it to
// vscode.lm.selectChatModels / sendRequest. Stop cancels the request's
// CancellationToken. S-19: resume takes the saved turns (vscode.lm keeps
// no session of its own), and `ask` answers one-shot requests (auto-titles).

import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { AgentProvider, AgentSession, AskOptions, ModelInfo, StartSessionOptions } from '../types';
import { type ChatTurn, type LmMessageFactory, NO_MODEL_MESSAGE, toLmMessages } from './lmMessages';
import { type LmModelPort, type LmPort, LmSession } from './lmSession';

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
    return new LmSession(randomUUID(), this.port, opts.systemContext, opts.model);
  }

  async resumeSession(sessionId: string, opts: StartSessionOptions): Promise<AgentSession> {
    // vscode.lm keeps no session: the saved turns are resent with every request.
    return new LmSession(sessionId, this.port, opts.systemContext, opts.model, opts.history ?? []);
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
  };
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
