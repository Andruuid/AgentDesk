// Chat controller (S-19): the thin dispatcher between one chat panel and
// one AgentSession. It forwards the webview's ready / send / abort to the
// session and the session's events to the webview (through the 50 ms
// StreamBatcher) and to the registered modules.
//
// Conflict rule: concerns live in their own modules under src/ui/chat/ and
// register here with `register(module)`: persistence (sessionPersistence.ts,
// S-19), header (chatHeaderInfo.ts, S-20), model choice (modelChoice.ts,
// S-20), status (S-21), permissions (permissions.ts, S-22), files touched
// (filesTouched.ts, S-23), vault safety (vaultSafety.ts, S-24), mentions
// (mentions.ts, S-25: reads the files a `send` mentions before the turn);
// later handoff (S-26), provider event mapping (S-35+). Provider switch
// (providerChoice.ts) and reasoning effort (effortChoice.ts): before the
// first message the panel can be handed to a new controller on another
// provider (`detach`, then a controller with `attached: true` + `start()`).

import type * as vscode from 'vscode';
import { StreamBatcher } from '../../core/chat/streamBatcher';
import type { AgentEvent, AgentSession, Attachment } from '../../providers/types';
import {
  type BillingView,
  forWebview,
  type HistoryItem,
  type HostToWebview,
  isStreamEvent,
  type Mention,
} from '../../shared/protocol/chat';
import type { ChatPanel, SessionMessage } from '../webviews/chatPanel';

/** A concern plugged into the controller. Every hook is optional. */
export interface ChatModule {
  /**
   * The user sent `text`; called before it goes to the session. S-25:
   * `attachments` = names of the files attached to it.
   */
  onUserMessage?(text: string, attachments: readonly string[]): void;
  /**
   * S-25: reads the files a message mentions (mentions.ts). The first
   * module that has it is used; files it can't attach are left out.
   */
  attachments?(mentions: readonly Mention[]): Promise<Attachment[]>;
  /**
   * S-24: work that must finish before the turn starts (the per-turn git
   * snapshot). The message goes to the session once every module's promise
   * settled, or after BEFORE_SEND_TIMEOUT_MS at the latest.
   */
  beforeSend?(): Promise<void> | undefined;
  /** Every session event, in order. */
  onEvent?(e: AgentEvent): void;
  /** The webview (re)loaded and got `init`: post the module's current state (S-20). */
  onReady?(): void;
  /** A webview message the controller does not handle itself (S-20: setModel, setDefaultModel). */
  onWebviewMessage?(msg: ModuleMessage): void;
  dispose?(): void;
}

/** Longest wait for `beforeSend` gates before a message goes to the session. */
export const BEFORE_SEND_TIMEOUT_MS = 3_000;

/** Webview messages handed to the modules. */
export type ModuleMessage = Exclude<SessionMessage, { type: 'ready' | 'send' | 'abort' }>;

/** What the webview shows when it (re)loads. */
export interface ChatSnapshot {
  title: string;
  history: HistoryItem[];
}

export interface ChatControllerOptions {
  panel: ChatPanel;
  /** Undefined for a read-only session (broken file, provider unavailable). */
  session: AgentSession | undefined;
  sessionId: string;
  providerLabel: string;
  /** S-37: the billing badge in the header. */
  billing?: BillingView;
  log: vscode.LogOutputChannel;
  /** Called on every webview `ready` (first load and reloads after the panel was hidden). */
  snapshot(): ChatSnapshot;
  /**
   * The panel's webview is already loaded (it was handed over from a
   * detached controller): nothing is queued; call `start()` once the
   * modules are registered.
   */
  attached?: boolean;
}

export class ChatController {
  private readonly modules: ChatModule[] = [];
  private readonly batcher: StreamBatcher;
  private readonly disposables: { dispose(): void }[] = [];
  /** Posts made before the webview's first `ready`. */
  private pending: HostToWebview[] | undefined = [];
  private disposed = false;
  private readonly disposeListeners = new Set<() => void>();

  constructor(private readonly o: ChatControllerOptions) {
    if (o.attached) this.pending = undefined;
    this.batcher = new StreamBatcher((events) => o.panel.post({ type: 'stream', events }));
    this.disposables.push(
      o.panel.onMessage((m) => this.handle(m)),
      o.panel.onDidDispose(() => this.dispose()),
    );
    if (o.session) {
      const session = o.session;
      this.disposables.push(session.events((e) => this.dispatch(e)));
    }
  }

  get sessionId(): string {
    return this.o.sessionId;
  }

  get readOnly(): boolean {
    return !this.o.session;
  }

  /** Fires once when the controller ends: the panel closed, or the panel was handed on (`detach`). */
  get onDidDispose(): vscode.Event<void> {
    return (listener: (e: void) => unknown, thisArgs?: unknown) => {
      const fn = (): void => void listener.call(thisArgs);
      this.disposeListeners.add(fn);
      return { dispose: () => this.disposeListeners.delete(fn) };
    };
  }

  /** The panel this controller drives (handed to the next controller by a provider switch). */
  get panel(): ChatPanel {
    return this.o.panel;
  }

  /** For an `attached` controller: sends `init` and lets the modules post their state. */
  start(): void {
    this.handle({ type: 'ready' });
  }

  register(module: ChatModule): void {
    this.modules.push(module);
  }

  /** A line in the chat that is not part of the transcript (e.g. "not saved"). */
  notice(level: 'info' | 'warning' | 'error', text: string): void {
    this.post({ type: 'notice', level, text });
  }

  setTitle(title: string): void {
    this.o.panel.setTitle(title);
    this.post({ type: 'title', title });
  }

  reveal(): void {
    this.o.panel.reveal();
  }

  /** Posts to the webview; queued until its first `ready`. */
  post(msg: HostToWebview): void {
    if (this.pending) this.pending.push(msg);
    else this.o.panel.post(msg);
  }

  private handle(msg: SessionMessage): void {
    switch (msg.type) {
      case 'ready': {
        const snap = this.o.snapshot();
        this.o.panel.post({
          type: 'init',
          sessionId: this.o.sessionId,
          providerLabel: this.o.providerLabel,
          title: snap.title,
          history: snap.history,
          readOnly: this.readOnly,
          ...(this.o.billing ? { billing: this.o.billing } : {}),
        });
        const queued = this.pending ?? [];
        this.pending = undefined;
        for (const m of queued) this.o.panel.post(m);
        for (const m of this.modules) this.safe(() => m.onReady?.());
        return;
      }
      case 'send': {
        const session = this.o.session;
        if (!session) return this.notice('info', 'This session is read-only.');
        const mentions = msg.mentions ?? [];
        const reader = mentions.length ? this.modules.find((m) => m.attachments) : undefined;
        if (!reader) return this.startTurn(session, msg.text, []);
        void reader.attachments!(mentions).then(
          (attachments) => this.startTurn(session, msg.text, attachments),
          (err: unknown) => {
            this.o.log.error(`Chat ${this.o.sessionId}: reading the attached files failed`, err);
            this.startTurn(session, msg.text, []);
          },
        );
        return;
      }
      case 'abort':
        void this.o.session?.abort();
        return;
      default:
        for (const m of this.modules) this.safe(() => m.onWebviewMessage?.(msg));
    }
  }

  /** Records the message, waits for the `beforeSend` gates, then runs the turn. */
  private startTurn(session: AgentSession, text: string, attachments: readonly Attachment[]): void {
    if (this.disposed) return;
    const names = attachments.map((a) => a.name);
    for (const m of this.modules) this.safe(() => m.onUserMessage?.(text, names));
    const send = (): void => {
      if (this.disposed) return;
      session.send(text, attachments.length ? attachments : undefined).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.o.log.error(`Chat ${this.o.sessionId}: send failed: ${message}`, err);
        this.dispatch({ type: 'error', code: 'unknown', message, retryable: true });
      });
    };
    const gates: Promise<unknown>[] = [];
    for (const m of this.modules) {
      this.safe(() => {
        const g = m.beforeSend?.();
        if (g) gates.push(g.catch((err: unknown) => this.o.log.error(`Chat ${this.o.sessionId}: before send`, err)));
      });
    }
    if (!gates.length) return send();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((r) => (timer = setTimeout(r, BEFORE_SEND_TIMEOUT_MS)));
    void Promise.race([Promise.all(gates), timeout]).then(() => {
      clearTimeout(timer);
      send();
    });
  }

  private dispatch(e: AgentEvent): void {
    if (isStreamEvent(e)) this.batcher.push(forWebview(e));
    if (e.type === 'error') this.o.log.error(`Chat ${this.o.sessionId}: ${e.code}: ${e.message}`);
    for (const m of this.modules) this.safe(() => m.onEvent?.(e));
  }

  private safe(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.o.log.error(`Chat ${this.o.sessionId}: a chat module failed`, err);
    }
  }

  dispose(): void {
    if (!this.end()) return;
    void this.o.session?.dispose();
    this.o.panel.dispose();
  }

  /**
   * Ends the controller and its session but keeps the panel open, so a new
   * controller can take it over (provider switch before the first message).
   */
  async detach(): Promise<void> {
    if (!this.end()) return;
    await this.o.session
      ?.dispose()
      .catch((err: unknown) => this.o.log.warn(`Chat ${this.o.sessionId}: ${String(err)}`));
  }

  /** Ends modules, listeners and batching; false when already ended. The session is the caller's. */
  private end(): boolean {
    if (this.disposed) return false;
    this.disposed = true;
    this.batcher.dispose();
    for (const d of this.disposables.splice(0)) d.dispose();
    for (const m of this.modules.splice(0)) this.safe(() => m.dispose?.());
    for (const fn of [...this.disposeListeners]) this.safe(fn);
    this.disposeListeners.clear();
    return true;
  }
}
