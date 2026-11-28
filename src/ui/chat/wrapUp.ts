// "Wrap Up" (S-26): the chat module that asks the session's provider for a
// handoff summary (Done / Open questions / Next steps, core/workflow/handoff.ts)
// with the transcript cut to budget, saves it as the session's `summary`
// and, for a session in a work item, writes the item's `handoff.md` (the
// previous one kept as `handoff.prev.md`). Inbox sessions get the summary
// only.
//
// Order: request → summary saved → handoff.md written. A failed or
// cancelled request writes nothing (handoff.md unchanged) and says why in
// the chat. Started from the header button (`wrapUp` message) or the
// "Wrap Up" command (features/handoff.ts → OpenSession.wrapUp).
// No vscode import: the feature passes in the progress notification.

import type * as vscode from 'vscode';
import type { SessionDocument } from '../../core/session/sessionFile';
import {
  hasExchange,
  parseSections,
  renderHandoff,
  summaryText,
  transcriptForSummary,
  wrapUpPrompt,
  writeHandoff,
} from '../../core/workflow/handoff';
import { VaultLockedError, type WriteLock } from '../../core/vault/writeLock';
import type { AgentProvider } from '../../providers/types';
import type { HostToWebview } from '../../shared/protocol/chat';
import type { ChatModule, ModuleMessage } from './chatController';

/** Longest wait for the provider's summary. */
export const WRAP_UP_TIMEOUT_MS = 120_000;

export type WrapUpResult =
  { ok: true; summary: string; handoffFile: string | undefined } | { ok: false; cancelled: boolean; reason: string };

export interface WrapUpOptions {
  doc: SessionDocument;
  provider: AgentProvider | undefined;
  persistence: { setSummary(summary: string): Promise<string | undefined> };
  /** The session's work item now (Move to Work Item changes it); undefined = Inbox. */
  item(): { dir: string; title: string } | undefined;
  writeLock: Pick<WriteLock, 'assertWritable'>;
  view: { post(msg: HostToWebview): void; notice(level: 'info' | 'warning' | 'error', text: string): void };
  /** Runs `run` with a cancellable progress notification; cancelling aborts the signal. */
  progress<T>(title: string, run: (signal: AbortSignal) => Promise<T>): Promise<T>;
  log: Pick<vscode.LogOutputChannel, 'info' | 'error'>;
  now?: () => Date;
  timeoutMs?: number;
}

export class WrapUpModule implements ChatModule {
  private running: Promise<WrapUpResult> | undefined;
  private disposed = false;

  constructor(private readonly o: WrapUpOptions) {}

  get available(): boolean {
    return typeof this.o.provider?.ask === 'function';
  }

  onReady(): void {
    this.postState();
  }

  onWebviewMessage(msg: ModuleMessage): void {
    if (msg.type === 'wrapUp') void this.run();
  }

  dispose(): void {
    this.disposed = true;
  }

  /** Runs one wrap-up (a second call while one runs joins it). Never throws. */
  run(): Promise<WrapUpResult> {
    if (this.running) return this.running;
    this.running = this.wrapUp().finally(() => {
      this.running = undefined;
      this.postState();
    });
    this.postState();
    return this.running;
  }

  private postState(): void {
    if (!this.disposed) this.o.view.post({ type: 'wrapUp', available: this.available, running: !!this.running });
  }

  private async wrapUp(): Promise<WrapUpResult> {
    const { doc, provider, view } = this.o;
    const item = this.o.item();
    const unchanged = item ? ' handoff.md was not changed.' : '';
    const fail = (reason: string, cancelled = false): WrapUpResult => {
      view.notice(
        cancelled ? 'info' : 'error',
        `Wrap Up ${cancelled ? 'cancelled' : 'failed'}: ${reason}.${unchanged}`,
      );
      return { ok: false, cancelled, reason };
    };
    const ask = provider?.ask?.bind(provider);
    if (!ask) return fail(`the provider "${provider?.label ?? doc.meta.provider}" can't write summaries`);
    if (!hasExchange(doc.turns)) return fail('there is nothing to summarize yet; send a message first');
    try {
      this.o.writeLock.assertWritable(); // don't spend a request that can't be saved
    } catch (err) {
      return fail(saveError(err));
    }

    const prompt = wrapUpPrompt({
      transcript: transcriptForSummary(doc.turns),
      sessionTitle: doc.meta.title,
      itemTitle: item?.title,
    });
    let raw: string;
    let cancelled = false;
    try {
      raw = await this.o.progress(`AgentDesk: wrapping up "${doc.meta.title}"…`, (signal) =>
        this.ask(ask, prompt, signal, () => (cancelled = true)),
      );
    } catch (err) {
      this.o.log.info(`Session ${doc.meta.id}: Wrap Up request failed: ${errorText(err)}`);
      return cancelled ? fail('the request was cancelled', true) : fail(errorText(err));
    }
    const sections = parseSections(raw);
    if (!sections) return fail('the provider returned an empty summary');

    const summary = summaryText(sections);
    let sessionFile: string | undefined;
    try {
      sessionFile = await this.o.persistence.setSummary(summary);
    } catch (err) {
      this.o.log.error(`Session ${doc.meta.id}: the summary was not saved`, err);
      return fail(`the summary was not saved: ${saveError(err)}`);
    }
    let handoffFile: string | undefined;
    if (item) {
      const created = (this.o.now?.() ?? new Date()).toISOString();
      const text = renderHandoff(
        item.dir,
        { sessionId: doc.meta.id, sessionTitle: doc.meta.title, sessionFile, created },
        sections,
      );
      try {
        handoffFile = (await writeHandoff(item.dir, text, { writeLock: this.o.writeLock })).file;
      } catch (err) {
        this.o.log.error(`Session ${doc.meta.id}: handoff.md was not written`, err);
        const reason = `the summary was saved to this session, but handoff.md was not written: ${saveError(err)}`;
        view.notice('error', `Wrap Up: ${reason}.`);
        return { ok: false, cancelled: false, reason };
      }
    }
    const where = item ? `this session and handoff.md of "${item.title}"` : 'this session (Inbox: no handoff.md)';
    view.notice('info', `Wrapped up; saved to ${where}.\n\n${summary}`);
    return { ok: true, summary, handoffFile };
  }

  /** The provider request, aborted by the progress' cancel or the timeout. */
  private async ask(
    ask: NonNullable<AgentProvider['ask']>,
    prompt: string,
    cancel: AbortSignal,
    onCancel: () => void,
  ): Promise<string> {
    const ctl = new AbortController();
    const abort = (): void => {
      onCancel();
      ctl.abort();
    };
    if (cancel.aborted) abort();
    cancel.addEventListener('abort', abort, { once: true });
    const ms = this.o.timeoutMs ?? WRAP_UP_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort();
        reject(new Error(`no answer within ${Math.round(ms / 1000)} s`));
      }, ms);
    });
    try {
      return await Promise.race([ask(prompt, { model: this.o.doc.meta.model, signal: ctl.signal }), timeout]);
    } finally {
      clearTimeout(timer);
      cancel.removeEventListener('abort', abort);
    }
  }
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0]!.replace(/\.$/, '');
}

function saveError(err: unknown): string {
  return err instanceof VaultLockedError ? 'the vault is write-locked' : errorText(err);
}
