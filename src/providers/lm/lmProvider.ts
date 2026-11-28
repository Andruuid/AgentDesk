// Copilot chat through vscode.lm (S-18): the first real provider. The
// session logic is in lmSession.ts (vscode-free); this file adapts it to
// vscode.lm.selectChatModels / sendRequest. Stop cancels the request's
// CancellationToken.

import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { AgentProvider, AgentSession, StartSessionOptions } from '../types';
import { type ChatTurn, type LmMessageFactory, toLmMessages } from './lmMessages';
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
    // S-19 hands the saved turns over; vscode.lm itself keeps no session.
    return new LmSession(sessionId, this.port, opts.systemContext, opts.model);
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
