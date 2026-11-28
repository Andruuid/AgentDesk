// vscode.lm message conversion and error mapping (S-18). No vscode import:
// the message constructors are injected (`LmMessageFactory`), so this is
// unit-tested in Node; lmProvider.ts passes vscode.LanguageModelChatMessage.

import { promptWithAttachments } from '../../core/context/attachments';
import type { AgentErrorCode, Attachment, HistoryTurn } from '../types';

/** One earlier exchange part kept in session memory (= a resumed HistoryTurn). */
export type ChatTurn = HistoryTurn;

/** Rough token count when the model can't count: ~4 characters per token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Share of `maxInputTokens` the request may use; the rest is left for overhead and the reply's framing. */
export const INPUT_BUDGET_SHARE = 0.9;

/**
 * Index of the first history turn to send so that the kept turns fit in
 * `budget` tokens (`sizes[i]` = tokens of `history[i]`). Drops the oldest
 * turns first and never starts on an assistant turn. Returns
 * `history.length` when nothing fits.
 */
export function firstKeptTurn(history: readonly ChatTurn[], sizes: readonly number[], budget: number): number {
  let total = sizes.reduce((a, b) => a + b, 0);
  let start = 0;
  while (start < history.length && (total > budget || history[start]!.role === 'assistant')) {
    total -= sizes[start]!;
    start++;
  }
  return start;
}

export interface LmMessageFactory<M> {
  user(text: string): M;
  assistant(text: string): M;
}

/**
 * vscode.lm has no system role: the system context goes first as a user
 * message. Then the earlier turns in order, then the new prompt. Empty
 * assistant turns (a turn stopped before any text) are dropped.
 */
export function toLmMessages<M>(
  factory: LmMessageFactory<M>,
  systemContext: string,
  history: readonly ChatTurn[],
  prompt: string,
): M[] {
  const out: M[] = [];
  if (systemContext.trim()) out.push(factory.user(systemContext));
  for (const turn of history) {
    if (!turn.text) continue;
    out.push(turn.role === 'user' ? factory.user(turn.text) : factory.assistant(turn.text));
  }
  out.push(factory.user(prompt));
  return out;
}

/**
 * S-25: the user message of a request: the prompt, then one block per
 * attached file (path label + fenced content, core/context/attachments.ts).
 * vscode.lm has no attachment part, so the files travel as text in the
 * same user message. The session keeps this text as the turn's history
 * (the model saw it); the transcript records only the file names.
 */
export function requestPrompt(prompt: string, attachments?: readonly Attachment[]): string {
  return promptWithAttachments(prompt, attachments);
}

export interface MappedLmError {
  code: AgentErrorCode;
  message: string;
  retryable: boolean;
}

export const NO_MODEL_MESSAGE =
  'No Copilot chat model is available. Sign in to GitHub Copilot in VS Code (Accounts menu) and make sure GitHub Copilot Chat is installed and enabled, then send again.';

/**
 * Maps what `selectChatModels` / `sendRequest` throw to readable text.
 * `vscode.LanguageModelError` carries `code` = `NoPermissions` (consent
 * declined), `Blocked` (quota or policy) or `NotFound`; it is matched by
 * shape so no vscode import is needed.
 */
export function mapLmError(err: unknown): MappedLmError {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
  const detail = err instanceof Error ? err.message : String(err);
  switch (code) {
    case 'NoPermissions':
      return {
        code: 'auth',
        message:
          'AgentDesk is not allowed to use Copilot models. Send again and choose "Allow" when VS Code asks, or grant access under Accounts > Manage Language Model Access.',
        retryable: true,
      };
    case 'Blocked':
      return {
        code: 'rateLimit',
        message: `Copilot blocked the request (quota or policy). Wait a moment and try again.${suffix(detail)}`,
        retryable: true,
      };
    case 'NotFound':
      return { code: 'modelNotFound', message: NO_MODEL_MESSAGE, retryable: true };
  }
  if (/\b(ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED|network|fetch failed)\b/i.test(detail)) {
    return {
      code: 'network',
      message: `Copilot could not be reached. Check your connection.${suffix(detail)}`,
      retryable: true,
    };
  }
  return { code: 'unknown', message: `Copilot request failed.${suffix(detail)}`, retryable: true };
}

function suffix(detail: string): string {
  return detail ? ` (${detail})` : '';
}
