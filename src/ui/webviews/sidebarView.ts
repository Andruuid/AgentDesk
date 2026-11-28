// The AgentDesk sidebar: a webview view (replaces the native tree view
// `agentdesk.tree`). The host builds a SidebarModel from the catalog and the
// live status bus (core/sidebar/sidebarModel.ts, front-matter only) and posts
// it whenever the AgentDeskTree data model fires (catalog change, live status,
// filter, write lock, phases …: every place that used to call tree.refresh).
// Pushes are coalesced and skipped while the view is hidden.
//
// Inbound `run` messages carry a command and a target id; the host checks the
// command against the sidebar menus (shared/protocol/sidebar.ts) and runs it
// with the tree node the old tree would have passed (ProjectNode, ItemNode,
// SessionNode, InboxNode, archive nodes), so command code is unchanged.

import * as vscode from 'vscode';
import type { Phase } from '../../core/model/phases';
import { buildSidebarModel } from '../../core/sidebar/sidebarModel';
import type { StatusBus } from '../../core/session/statusBus';
import type { Catalog } from '../../core/vault/catalog';
import type { WriteLock } from '../../core/vault/writeLock';
import {
  OPEN_EXTERNAL_SESSION,
  OPEN_SESSION,
  OPEN_TODAY_SESSION,
  parseSidebarWebviewMessage,
  sidebarCommandAllowed,
  type SidebarHostToWebview,
  type SidebarNotice,
  type SidebarTarget,
} from '../../shared/protocol/sidebar';
import type { AgentDeskNode, AgentDeskTree } from '../tree/agentDeskTree';
import { ArchiveGroupNode, ArchivedItemNode, ArchivedSessionNode } from '../tree/nodes/archiveNode';
import { InboxNode } from '../tree/nodes/inboxNode';
import { ItemNode } from '../tree/nodes/itemNode';
import { ProjectNode } from '../tree/nodes/projectNode';
import { SessionNode } from '../tree/nodes/sessionNode';
import { buildWebviewHtml } from './webviewHtml';

export const SIDEBAR_VIEW_ID = 'agentdesk.sidebar';
const WEBVIEW_DIR = ['dist', 'webview'];
const PUSH_MS = 40;

export interface SidebarViewOptions {
  extension: vscode.ExtensionContext;
  log: vscode.LogOutputChannel;
  tree: AgentDeskTree;
  catalog: Catalog;
  statusBus: StatusBus;
  writeLock: WriteLock;
  vaultRoot(): string;
  /** Configured phases, read on each use. */
  phases(): readonly Phase[];
}

/** What features may set on the sidebar view (S-21 badge). */
export interface SidebarHandle {
  badge: vscode.ViewBadge | undefined;
}

export class SidebarView implements vscode.WebviewViewProvider, SidebarHandle, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private ready = false;
  private dirty = true;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private archiveOpen = false;
  private currentBadge: vscode.ViewBadge | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly o: SidebarViewOptions) {
    this.disposables.push(
      o.tree.onDidChangeTreeData(() => this.schedule()),
      o.writeLock.onDidChange(() => this.schedule()),
    );
  }

  get badge(): vscode.ViewBadge | undefined {
    return this.currentBadge;
  }

  set badge(b: vscode.ViewBadge | undefined) {
    this.currentBadge = b;
    if (this.view) this.view.badge = b;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const root = vscode.Uri.joinPath(this.o.extension.extensionUri, ...WEBVIEW_DIR);
    view.webview.options = { enableScripts: true, localResourceRoots: [root] };
    view.webview.html = buildWebviewHtml({
      cspSource: view.webview.cspSource,
      scriptUri: view.webview.asWebviewUri(vscode.Uri.joinPath(root, 'sidebar.js')).toString(),
      styleUri: view.webview.asWebviewUri(vscode.Uri.joinPath(root, 'sidebar.css')).toString(),
      title: 'AgentDesk',
    });
    view.badge = this.currentBadge;
    const subs = [
      view.webview.onDidReceiveMessage((raw: unknown) => void this.receive(raw)),
      view.onDidChangeVisibility(() => {
        if (view.visible && this.dirty) this.schedule();
      }),
    ];
    view.onDidDispose(() => {
      subs.forEach((d) => d.dispose());
      if (this.view === view) {
        this.view = undefined;
        this.ready = false;
      }
    });
  }

  private schedule(): void {
    this.dirty = true;
    if (this.timer || !this.view || !this.ready) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.push();
    }, PUSH_MS);
  }

  private async push(): Promise<void> {
    const view = this.view;
    if (!view || !this.ready) return;
    if (!view.visible) return; // stays dirty; pushed when shown
    this.dirty = false;
    try {
      await this.o.catalog.ready();
      const model = buildSidebarModel({
        catalog: this.o.catalog,
        live: this.o.statusBus.all(),
        phases: this.o.phases(),
        now: Date.now(),
        notices: this.notices(),
        ...(this.o.tree.filterInfo ? { filter: this.o.tree.filterInfo } : {}),
        archiveOpen: this.archiveOpen,
      });
      const message: SidebarHostToWebview = { type: 'model', model, now: Date.now() };
      void view.webview.postMessage(message);
    } catch (err) {
      this.o.log.error('Sidebar: building the model failed', err);
    }
  }

  private notices(): SidebarNotice[] {
    const out: SidebarNotice[] = [];
    const s = this.o.writeLock.state;
    if (s.locked && s.code !== 'checking') out.push({ text: 'Vault write-locked', level: 'error', tooltip: s.reason });
    if (!this.o.catalog.vaultExists) {
      out.push({
        text: `No vault at ${this.o.catalog.root ?? this.o.vaultRoot()}`,
        level: 'warning',
        tooltip: 'Set agentdesk.vaultPath or create the folder.',
      });
    }
    return out;
  }

  private async receive(raw: unknown): Promise<void> {
    const parsed = parseSidebarWebviewMessage(raw);
    if (!parsed.ok) {
      this.o.log.warn(`Sidebar: ignored an invalid message: ${parsed.error}`);
      return;
    }
    const msg = parsed.message;
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        this.dirty = true;
        void this.push();
        return;
      case 'archiveOpen':
        this.archiveOpen = msg.open;
        this.schedule();
        return;
      case 'openLive':
        await this.exec(OPEN_TODAY_SESSION, msg.sessionId);
        return;
      case 'global':
        await this.exec(msg.command);
        return;
      case 'run': {
        if (!sidebarCommandAllowed(msg.command, msg.target.kind)) {
          this.o.log.warn(`Sidebar: command ${msg.command} is not offered on a ${msg.target.kind}`);
          return;
        }
        await this.o.catalog.ready();
        // A click opens by file, like the old tree's item command (also for archived sessions).
        if (msg.command === OPEN_SESSION || msg.command === OPEN_EXTERNAL_SESSION) {
          await this.exec(msg.command, msg.target.id);
          return;
        }
        const node = this.nodeFor(msg.target);
        if (!node) {
          void vscode.window.showWarningMessage('AgentDesk: that entry is no longer in the vault.');
          return;
        }
        await this.exec(msg.command, node);
        return;
      }
    }
  }

  /** The tree node the old tree passed to its commands for this target. */
  private nodeFor(t: SidebarTarget): AgentDeskNode | undefined {
    const c = this.o.catalog;
    switch (t.kind) {
      case 'project': {
        const p = c.project(t.id);
        return p && new ProjectNode(p);
      }
      case 'item': {
        const i = c.item(t.id);
        return i && !i.archived ? new ItemNode(i, this.o.phases(), c.labels()) : undefined;
      }
      case 'session': {
        const s = c.sessionByFile(t.id);
        return s && new SessionNode(s);
      }
      case 'inbox':
        return new InboxNode();
      case 'archivedProject': {
        const archived = c.archivedProject(t.id);
        return archived && new ArchiveGroupNode(t.id, archived, c.project(t.id));
      }
      case 'archivedItem': {
        const i = c.item(t.id);
        return i && new ArchivedItemNode(i, this.o.phases(), c.labels());
      }
      case 'archivedSession': {
        const s = c.sessionByFile(t.id);
        return s && new ArchivedSessionNode(s);
      }
    }
  }

  private async exec(command: string, ...args: unknown[]): Promise<void> {
    try {
      await vscode.commands.executeCommand(command, ...args);
    } catch (err) {
      this.o.log.error(`Sidebar: ${command} failed`, err);
    }
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.disposables.forEach((d) => d.dispose());
  }
}
