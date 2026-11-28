// Chat webview panel (S-05): owns one WebviewPanel and one AgentSession and
// moves messages between them. Every inbound message goes through the zod
// guard; stream events reach the webview through the 50 ms StreamBatcher.
// S-19's chatController takes over session wiring; this file stays the
// webview side (HTML, guard, posting). S-18 adds the code block actions
// (Insert at Cursor, Copy) and notices.

import * as vscode from 'vscode';
import { StreamBatcher } from '../../core/chat/streamBatcher';
import type { AgentProvider, AgentSession } from '../../providers/types';
import { type HostToWebview, type WebviewToHost, isStreamEvent, parseWebviewMessage } from '../../shared/protocol/chat';
import { type LastEditorTracker, insertAtCursor } from '../chat/insertAtCursor';
import { buildWebviewHtml } from './webviewHtml';

export const CHAT_VIEW_TYPE = 'agentdesk.chat';
const WEBVIEW_DIR = ['dist', 'webview'];
export const NO_EDITOR_NOTICE = 'No editor is open. Open a file, place the cursor, then click Insert at Cursor again.';

export interface ChatPanelOptions {
  extension: vscode.ExtensionContext;
  log: vscode.LogOutputChannel;
  provider: AgentProvider;
  cwd: string;
  editors: LastEditorTracker;
  /** Shown once the webview is ready, e.g. a provider fallback. */
  notice?: string;
}

export class ChatPanel implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly batcher: StreamBatcher;
  private disposed = false;

  static async open(o: ChatPanelOptions): Promise<ChatPanel> {
    const { extension, log, provider, cwd } = o;
    const session = await provider.startSession({ cwd, extraReadDirs: [], systemContext: '' });
    const root = vscode.Uri.joinPath(extension.extensionUri, ...WEBVIEW_DIR);
    const panel = vscode.window.createWebviewPanel(CHAT_VIEW_TYPE, 'AgentDesk Chat', vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [root],
    });
    const webview = panel.webview;
    webview.html = buildWebviewHtml({
      cspSource: webview.cspSource,
      scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(root, 'chat.js')).toString(),
      styleUri: webview.asWebviewUri(vscode.Uri.joinPath(root, 'chat.css')).toString(),
      title: 'AgentDesk Chat',
    });
    log.info(`Chat session ${session.sessionId} started with provider "${provider.id}"`);
    return new ChatPanel(panel, session, o);
  }

  private readonly provider: AgentProvider;
  private readonly log: vscode.LogOutputChannel;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly session: AgentSession,
    private readonly options: ChatPanelOptions,
  ) {
    this.provider = options.provider;
    this.log = options.log;
    this.batcher = new StreamBatcher((events) => this.post({ type: 'stream', events }));
    this.disposables.push(
      panel.webview.onDidReceiveMessage((raw: unknown) => this.receive(raw)),
      panel.onDidDispose(() => this.dispose()),
      session.events((e) => {
        if (isStreamEvent(e)) this.batcher.push(e);
        if (e.type === 'error') this.log.error(`Chat ${session.sessionId}: ${e.code}: ${e.message}`);
      }),
    );
  }

  /** Fires when the user closes the panel. */
  get onDidDispose(): vscode.Event<void> {
    return this.panel.onDidDispose;
  }

  private receive(raw: unknown): void {
    const parsed = parseWebviewMessage(raw);
    if (!parsed.ok) {
      this.log.warn(`Chat webview sent a malformed message, ignored: ${parsed.error} (got ${preview(raw)})`);
      return;
    }
    this.handle(parsed.message);
  }

  private handle(msg: WebviewToHost): void {
    switch (msg.type) {
      case 'ready':
        this.post({ type: 'init', sessionId: this.session.sessionId, providerLabel: this.provider.label });
        if (this.options.notice) this.post({ type: 'notice', level: 'info', text: this.options.notice });
        return;
      case 'send':
        this.session.send(msg.text).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          this.log.error(`Chat ${this.session.sessionId}: send failed: ${message}`, err);
          this.batcher.push({ type: 'error', code: 'unknown', message, retryable: true });
        });
        return;
      case 'abort':
        void this.session.abort();
        return;
      case 'insertCode':
        insertAtCursor(this.options.editors, msg.code).then(
          (ok) => {
            if (!ok) this.post({ type: 'notice', level: 'info', text: NO_EDITOR_NOTICE });
          },
          (err: unknown) => {
            this.log.error('Insert at Cursor failed', err);
            this.post({ type: 'notice', level: 'error', text: `Insert at Cursor failed: ${errorText(err)}` });
          },
        );
        return;
      case 'copyCode':
        void vscode.env.clipboard.writeText(msg.code);
        return;
    }
  }

  private post(msg: HostToWebview): void {
    if (!this.disposed) void this.panel.webview.postMessage(msg);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.batcher.dispose();
    for (const d of this.disposables.splice(0)) d.dispose();
    void this.session.dispose();
    this.panel.dispose();
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function preview(raw: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(raw) ?? String(raw);
  } catch {
    s = String(raw);
  }
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
}
