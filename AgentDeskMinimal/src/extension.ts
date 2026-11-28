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
    vscode.commands.registerCommand('agentdeskMinimal.chooseProjects', () => board.chooseProjects()),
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
      case 'chooseProjects':
        await this.chooseProjects();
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

  /** Multi-select of every project with sessions; the checked ones are on the board. */
  async chooseProjects(): Promise<void> {
    if (!this.sessions.size) await this.refresh();
    const items = this.store.summaries(this.all).map((p) => ({
      label: p.name,
      description: p.sessions ? `${p.sessions} session${p.sessions === 1 ? '' : 's'}` : 'no recent sessions',
      detail: p.updated ? `Last active ${new Date(p.updated).toLocaleString()}` : undefined,
      picked: p.included,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Projects on the board',
      placeHolder: 'Check the projects to show; the others stay off the board',
      canPickMany: true,
      matchOnDescription: true,
    });
    if (!picked) return;
    await this.store.setIncluded(picked.map((p) => p.label));
    this.post();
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

// Internal commands of the Agents window (VS Code 1.148, sessions.desktop.main.js).
// Not an API: they may change with any VS Code release, so every use is
// guarded and logged.
const AW_SESSION_INFO = '_chat.voice.getSessionInfo';
const AW_RESOLVE = '_chat.voice.resolveSession';
const AW_SWITCH = '_chat.voice.switchToSession';

interface AgentsWindowSession {
  id: string;
  label?: string;
}

/** The Agents window's own session list (its newest 20), each with its resource URI. */
async function agentsWindowSessions(commands: Set<string>): Promise<AgentsWindowSession[]> {
  if (!commands.has(AW_SESSION_INFO)) return [];
  try {
    const raw = await vscode.commands.executeCommand<string>(AW_SESSION_INFO);
    const info = JSON.parse(raw ?? '{}') as { sessions?: AgentsWindowSession[] };
    return Array.isArray(info.sessions) ? info.sessions : [];
  } catch (e) {
    log.warn(`${AW_SESSION_INFO} failed: ${String(e)}`);
    return [];
  }
}

/** The session's resource URI in the Agents window, or undefined when it isn't listed there. */
async function resolveInAgentsWindow(s: DiskSession, commands: Set<string>): Promise<string | undefined> {
  const listed = (await agentsWindowSessions(commands)).find((x) => x.id.includes(s.id));
  if (listed) return listed.id;
  if (!commands.has(AW_RESOLVE)) return undefined;
  const schemes = [sessionResource(s).scheme, 'agent-host-copilotcli', 'copilotcli', 'agent-host-claude', 'claude-code'];
  const candidates = [...new Set(schemes)].map((scheme) => vscode.Uri.from({ scheme, path: `/${s.id}` }).toString());
  for (const query of [...candidates, s.title]) {
    try {
      const hit = await vscode.commands.executeCommand<string | undefined>(AW_RESOLVE, query);
      if (hit && (hit.includes(s.id) || query === s.title)) return hit;
    } catch (e) {
      log.warn(`${AW_RESOLVE} failed: ${String(e)}`);
      return undefined;
    }
  }
  return undefined;
}

/**
 * Card click. In an editor window: VS Code's "Open in Agents Window". Inside
 * the Agents window: find the session's own resource there and switch to it.
 * Never a terminal (that is a separate menu entry).
 */
async function openInAgentsWindow(s: DiskSession): Promise<void> {
  const commands = new Set(await vscode.commands.getCommands(true));
  if (commands.has(OPEN_IN_AGENTS)) {
    const uri = sessionResource(s);
    log.info(`open in Agents window (from an editor window): ${uri.toString()} (client ${s.client ?? '-'})`);
    try {
      await vscode.commands.executeCommand(OPEN_IN_AGENTS, uri);
    } catch (e) {
      log.error(`  failed: ${String(e)}`);
      void vscode.window.showWarningMessage(`Could not open the session in the Agents window: ${String(e)}`);
    }
    return;
  }

  const resource = await resolveInAgentsWindow(s, commands);
  log.info(`open in this Agents window: ${s.provider}:${s.id} -> ${resource ?? 'not in its list'}`);
  if (!resource) {
    const pick = await vscode.window.showInformationMessage(
      `"${s.title}" is not in the Agents window's session list, so it can't open there.`,
      'Resume in terminal',
    );
    if (pick) resumeInTerminal(s);
    return;
  }
  if (commands.has(AW_SWITCH)) {
    try {
      const ok = await vscode.commands.executeCommand<boolean>(AW_SWITCH, resource);
      log.info(`  ${AW_SWITCH}: ${String(ok)}`);
      if (ok) return;
    } catch (e) {
      log.warn(`  ${AW_SWITCH} failed: ${String(e)}`);
    }
  }
  try {
    // The Agents window opens a known session's resource like a session link.
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.parse(resource));
    log.info('  vscode.open returned');
  } catch (e) {
    log.error(`  vscode.open failed: ${String(e)}`);
    void vscode.window.showWarningMessage(`Could not open the session: ${String(e)}`);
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
  const all = new Set(await vscode.commands.getCommands(true));
  log.info(`Agents window commands: ${[AW_SESSION_INFO, AW_RESOLVE, AW_SWITCH].map((c) => `${c}=${all.has(c)}`).join(', ')}`);
  const listed = await agentsWindowSessions(all);
  log.info(`Agents window sessions (${listed.length}):\n  ${listed.map((x) => `${x.id}  ${x.label ?? ''}`).join('\n  ')}`);
  await board.refresh();
  const by = new Map<string, number>();
  for (const s of board.all) by.set(`${s.provider}/${s.client ?? '-'}`, (by.get(`${s.provider}/${s.client ?? '-'}`) ?? 0) + 1);
  log.info(`sessions: ${[...by].map(([k, n]) => `${k}=${n}`).join(', ') || 'none'}`);
}
