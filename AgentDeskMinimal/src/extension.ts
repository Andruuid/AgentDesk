// AgentDesk Minimal (prototype): a kanban board over the agent sessions that
// Claude Code and Copilot (CLI and VS Code's Agents window) keep on disk. No
// chat of its own: a card click opens the session in the Agents window. The
// board shows as an editor tab and as a sidebar view, so we can see which of
// the two the Agents window shows. Everything we learn goes to the
// "AgentDesk Minimal" output channel.

import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { BoardStore, cardKey } from './board/boardStore';
import { listClaudeSessions } from './sessions/claudeSessions';
import { listCopilotSessions } from './sessions/copilotSessions';
import type { DiskSession } from './sessions/types';
import { type HostToWebview, isPhase, type WebviewToHost } from './shared/protocol';

const OPEN_IN_AGENTS = 'workbench.action.chat.openSessionInAgentsWindow';
const POLL_MS = 20_000;

let log: vscode.LogOutputChannel;

export function activate(context: vscode.ExtensionContext): void {
  log = vscode.window.createOutputChannel('AgentDesk Minimal', { log: true });
  const store = new BoardStore(join(context.globalStorageUri.fsPath, 'board.json'));
  const board = new Board(context, store);
  context.subscriptions.push(
    log,
    board,
    vscode.window.registerWebviewViewProvider('agentdeskMinimal.board', board, {
      webviewOptions: { retainContextWhenHidden: false },
    }),
    vscode.commands.registerCommand('agentdeskMinimal.openBoard', () => board.openPanel()),
    vscode.commands.registerCommand('agentdeskMinimal.refresh', () => board.refresh()),
    vscode.commands.registerCommand('agentdeskMinimal.diagnose', () => diagnose(board)),
  );
  log.info(`activated in ${vscode.env.appName} ${vscode.version}, host ${vscode.env.appHost}`);
  void store.load().then(() => board.refresh());
}

export function deactivate(): void {}

class Board implements vscode.WebviewViewProvider, vscode.Disposable {
  private sessions = new Map<string, DiskSession>();
  private readonly webviews = new Map<vscode.Webview, 'panel' | 'view'>();
  private panel?: vscode.WebviewPanel;
  private timer?: ReturnType<typeof setInterval>;
  private refreshing?: Promise<void>;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly store: BoardStore,
  ) {}

  get all(): DiskSession[] {
    return [...this.sessions.values()];
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    log.info('sidebar board view resolved');
    this.attach(view.webview, 'view', view);
    view.onDidChangeVisibility(() => view.visible && void this.refresh());
  }

  openPanel(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel('agentdeskMinimal.boardPanel', 'Board', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [this.distUri()],
    });
    panel.iconPath = new vscode.ThemeIcon('project');
    this.panel = panel;
    this.attach(panel.webview, 'panel', panel);
    panel.onDidDispose(() => (this.panel = undefined));
  }

  private distUri(): vscode.Uri {
    return vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview');
  }

  private attach(webview: vscode.Webview, surface: 'panel' | 'view', owner: { onDidDispose: vscode.Event<void> }): void {
    webview.options = { enableScripts: true, localResourceRoots: [this.distUri()] };
    webview.html = this.html(webview);
    this.webviews.set(webview, surface);
    const sub = webview.onDidReceiveMessage((m: WebviewToHost) => void this.onMessage(m));
    owner.onDidDispose(() => {
      sub.dispose();
      this.webviews.delete(webview);
      if (!this.webviews.size) this.stopPolling();
    });
    this.startPolling();
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('base64');
    const js = webview.asWebviewUri(vscode.Uri.joinPath(this.distUri(), 'board.js'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.distUri(), 'board.css'));
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
      `font-src ${webview.cspSource}`,
    ].join('; ');
    return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${css}"></head>
<body><div id="root"></div><script type="module" nonce="${nonce}" src="${js}"></script></body></html>`;
  }

  private startPolling(): void {
    this.timer ??= setInterval(() => void this.refresh(), POLL_MS);
  }

  private stopPolling(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  refresh(): Promise<void> {
    this.refreshing ??= this.load().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async load(): Promise<void> {
    const days = vscode.workspace.getConfiguration('agentdeskMinimal').get<number>('maxAgeDays', 30);
    const since = new Date(Date.now() - days * 86_400_000);
    const started = Date.now();
    const [claude, copilot] = await Promise.all([listClaudeSessions(since), listCopilotSessions(since)]);
    // Test and SDK runs in the temp folder are noise on a board.
    const tmp = tmpdir().toLowerCase();
    const shown = [...claude, ...copilot].filter((s) => s.cwd && !s.cwd.toLowerCase().startsWith(tmp));
    this.sessions = new Map(shown.map((s) => [cardKey(s), s]));
    log.debug(
      `found ${claude.length} Claude + ${copilot.length} Copilot sessions (${shown.length} outside temp) in ${Date.now() - started} ms`,
    );
    this.post();
  }

  private post(): void {
    const model = this.store.model(this.all);
    for (const [webview, surface] of this.webviews) {
      const msg: HostToWebview = { type: 'model', model, surface };
      void webview.postMessage(msg);
    }
  }

  private async onMessage(m: WebviewToHost): Promise<void> {
    switch (m.type) {
      case 'ready':
        this.post();
        return;
      case 'refresh':
        await this.refresh();
        return;
      case 'move':
        if (!isPhase(m.phase) || !this.sessions.has(m.key)) return;
        await this.store.setPhase(m.key, m.phase);
        this.post();
        return;
      case 'action': {
        const s = this.sessions.get(m.key);
        if (!s) return;
        if (m.action === 'open') await openInAgentsWindow(s);
        else if (m.action === 'terminal') resumeInTerminal(s);
        else if (m.action === 'file') await showFile(s);
        else if (m.action === 'project') await this.pickProject(m.key);
        return;
      }
    }
  }

  private async pickProject(key: string): Promise<void> {
    const model = this.store.model(this.all);
    const current = model.cards.find((c) => c.key === key)?.project;
    const name = await vscode.window.showInputBox({
      title: 'Project of this session',
      prompt: `Existing: ${model.projects.join(', ')}. Empty = from the folder.`,
      value: current,
    });
    if (name === undefined) return;
    await this.store.setProject(key, name);
    this.post();
  }

  dispose(): void {
    this.stopPolling();
  }
}

/** The URI the Agents window knows the session by. Prototype: we log what we try. */
function sessionResource(s: DiskSession): vscode.Uri {
  const scheme =
    s.provider === 'copilot'
      ? s.client === 'vscode-agent-host'
        ? 'agent-host-copilotcli'
        : 'copilotcli'
      : vscode.workspace.getConfiguration('agentdeskMinimal').get<string>('claudeSessionScheme', 'agent-host-claude');
  return vscode.Uri.from({ scheme, path: `/${s.id}` });
}

async function openInAgentsWindow(s: DiskSession): Promise<void> {
  const uri = sessionResource(s);
  const commands = await vscode.commands.getCommands(true);
  if (!commands.includes(OPEN_IN_AGENTS)) {
    log.warn(`${OPEN_IN_AGENTS} not available here; resuming ${uri.toString()} in a terminal instead`);
    resumeInTerminal(s);
    return;
  }
  log.info(`open in Agents window: ${uri.toString()} (client ${s.client ?? '-'})`);
  try {
    await vscode.commands.executeCommand(OPEN_IN_AGENTS, uri);
    log.info('  command returned without error');
  } catch (e) {
    log.error(`  failed: ${String(e)}`);
    void vscode.window.showWarningMessage(`Could not open the session in the Agents window: ${String(e)}`);
  }
}

function resumeInTerminal(s: DiskSession): void {
  const cli = s.provider === 'claude' ? 'claude' : 'copilot';
  const term = vscode.window.createTerminal({ name: `${cli}: ${s.title.slice(0, 30)}`, cwd: s.cwd || undefined });
  term.show();
  term.sendText(`${cli} --resume ${s.id}`);
  log.info(`resume in terminal: ${cli} --resume ${s.id} (cwd ${s.cwd})`);
}

async function showFile(s: DiskSession): Promise<void> {
  const file = s.provider === 'claude' ? s.path : join(s.path, 'workspace.yaml');
  await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true });
}

async function diagnose(board: Board): Promise<void> {
  log.show(true);
  log.info('--- diagnose ---');
  log.info(`app ${vscode.env.appName} ${vscode.version}, host ${vscode.env.appHost}, uriScheme ${vscode.env.uriScheme}`);
  log.info(`remote ${vscode.env.remoteName ?? '-'}, ui kind ${vscode.env.uiKind}`);
  log.info(`workspace folders: ${(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.toString()).join(', ') || '-'}`);
  const commands = (await vscode.commands.getCommands(true)).filter((c) =>
    /agentSession|agentsWindow|AgentsWindow|chat\.open|chatSessions/i.test(c),
  );
  log.info(`agent related commands (${commands.length}):\n  ${commands.sort().join('\n  ')}`);
  await board.refresh();
  const by = new Map<string, number>();
  for (const s of board.all) by.set(`${s.provider}/${s.client ?? '-'}`, (by.get(`${s.provider}/${s.client ?? '-'}`) ?? 0) + 1);
  log.info(`sessions: ${[...by].map(([k, n]) => `${k}=${n}`).join(', ') || 'none'}`);
}
