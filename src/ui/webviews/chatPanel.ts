// Chat webview panel (S-05): owns one WebviewPanel. Every inbound message
// goes through the zod guard. S-19 moved the session wiring to
// ui/chat/chatController.ts: this file is the webview side only (HTML,
// guard, posting, title) plus the code block actions of S-18 (Insert at
// Cursor, Copy), which need no session.

import * as vscode from 'vscode';
import { type HostToWebview, type WebviewToHost, parseWebviewMessage } from '../../shared/protocol/chat';
import { type LastEditorTracker, insertAtCursor } from '../chat/insertAtCursor';
import { buildWebviewHtml } from './webviewHtml';

export const CHAT_VIEW_TYPE = 'agentdesk.chat';
const WEBVIEW_DIR = ['dist', 'webview'];
export const NO_EDITOR_NOTICE = 'No editor is open. Open a file, place the cursor, then click Insert at Cursor again.';

/** Messages the panel does not handle itself; they go to the chat controller. */
export type SessionMessage = Extract<
  WebviewToHost,
  {
    type:
      | 'ready'
      | 'send'
      | 'abort'
      | 'setModel'
      | 'setDefaultModel'
      | 'permission'
      | 'openFileTouched'
      | 'vaultCopyAction'
      | 'mentionQuery'
      | 'wrapUp'
      | 'setProvider'
      | 'setEffort'
      | 'setMode'
      | 'planAnswer'
      | 'toggleFavorite';
  }
>;

export interface ChatPanelOptions {
  extension: vscode.ExtensionContext;
  log: vscode.LogOutputChannel;
  editors: LastEditorTracker;
  title: string;
}

export class ChatPanel implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly messages = new vscode.EventEmitter<SessionMessage>();
  /** ready / send / abort / setModel / setDefaultModel / permission / openFileTouched / vaultCopyAction / mentionQuery from the webview, already validated. */
  readonly onMessage = this.messages.event;
  private disposed = false;

  static create(o: ChatPanelOptions): ChatPanel {
    const root = vscode.Uri.joinPath(o.extension.extensionUri, ...WEBVIEW_DIR);
    const panel = vscode.window.createWebviewPanel(CHAT_VIEW_TYPE, o.title, vscode.ViewColumn.Active, {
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
    return new ChatPanel(panel, o);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly options: ChatPanelOptions,
  ) {
    this.disposables.push(
      this.messages,
      panel.webview.onDidReceiveMessage((raw: unknown) => this.receive(raw)),
      panel.onDidDispose(() => this.dispose()),
    );
  }

  /** Fires when the user closes the panel. */
  get onDidDispose(): vscode.Event<void> {
    return this.panel.onDidDispose;
  }

  /** The panel is the active editor tab (S-21: "Mark as Done" from the chat title bar). */
  get active(): boolean {
    return !this.disposed && this.panel.active;
  }

  /** Visible, active and its window has focus (S-21: no notification then). */
  get focused(): boolean {
    return !this.disposed && this.panel.visible && this.panel.active && vscode.window.state.focused;
  }

  setTitle(title: string): void {
    if (!this.disposed) this.panel.title = title;
  }

  reveal(): void {
    if (!this.disposed) this.panel.reveal();
  }

  post(msg: HostToWebview): void {
    if (!this.disposed) void this.panel.webview.postMessage(msg);
  }

  private receive(raw: unknown): void {
    const parsed = parseWebviewMessage(raw);
    if (!parsed.ok) {
      this.options.log.warn(`Chat webview sent a malformed message, ignored: ${parsed.error} (got ${preview(raw)})`);
      return;
    }
    const msg = parsed.message;
    switch (msg.type) {
      case 'insertCode':
        insertAtCursor(this.options.editors, msg.code).then(
          (ok) => {
            if (!ok) this.post({ type: 'notice', level: 'info', text: NO_EDITOR_NOTICE });
          },
          (err: unknown) => {
            this.options.log.error('Insert at Cursor failed', err);
            this.post({ type: 'notice', level: 'error', text: `Insert at Cursor failed: ${errorText(err)}` });
          },
        );
        return;
      case 'copyCode':
        void vscode.env.clipboard.writeText(msg.code);
        return;
      default:
        this.messages.fire(msg);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const d of this.disposables.splice(0)) d.dispose();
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
