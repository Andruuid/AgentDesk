// Kanban board webview panel (S-10). One instance per window; the feature
// module (features/board.ts) reveals it if open. Every inbound message goes
// through the zod guard. The model is built from the catalog only (no file
// reads) and pushed whole on every change; `move` writes the phase via
// setItemPhase (writeLock-guarded) and answers with `moveResult`, so the
// webview keeps or snaps back its optimistic move.
//
// S-11: cards carry session data from the catalog and the live dot from
// LiveStatusSource; a live-status change re-pushes the model (coalesced,
// well within 1 s). The filter is applied in the webview; the host persists
// it in workspaceState (FILTER_STATE_KEY, per workspace, survives closing the
// panel and restarts) and sends it after `ready`.
//
// S-16: `search` runs the box's query (full filter syntax) through
// searchBoard (catalog metadata, plus the index's full-text hits for free
// text) and answers with the matching item ids; a catalog change re-runs the
// last search. The
// filter's `showArchived` decides whether archived items are in the model;
// `restore` runs RESTORE_COMMAND with the item id.
//
// A card click posts `openChat`: the item's most recent non-archived session
// (latestSession) is revealed or opened through OPEN_SESSION_COMMAND (which
// reuses an open panel), else `agentdesk.newSession` starts one for the item,
// like the item panel's New Session. `open` (card menu "Item details…") still
// opens the detail panel.

import * as vscode from 'vscode';
import { buildBoardModel, phaseForColumn } from '../../core/board/boardModel';
import { searchBoard } from '../../core/board/boardSearch';
import { latestSession } from '../../core/board/latestSession';
import type { SearchService } from '../../core/index/searchService';
import type { Phase } from '../../core/model/phases';
import type { ColorTheme } from '../../core/model/projectColors';
import { setItemPhase } from '../../core/vault/itemRepo';
import type { LiveStatusSource } from '../../core/session/liveStatus';
import type { CatalogReader } from '../../core/vault/catalog';
import type { SharedLock } from '../../core/vault/sharedLock';
import { VaultLockedError, type WriteLock } from '../../core/vault/writeLock';
import {
  type BoardHostToWebview,
  type BoardWebviewToHost,
  parseBoardWebviewMessage,
} from '../../shared/protocol/board';
import { parseStoredFilter } from '../../shared/boardFilter';
import { OPEN_SESSION_COMMAND } from '../tree/nodes/sessionNode';
import { buildWebviewHtml } from './webviewHtml';

export const BOARD_VIEW_TYPE = 'agentdesk.board';
const WEBVIEW_DIR = ['dist', 'webview'];
export const FILTER_STATE_KEY = 'agentdesk.board.filter';
/** `agentdesk.newSession` (features/chat.ts; not imported, to keep the panel free of the chat feature). */
const NEW_SESSION_COMMAND = 'agentdesk.newSession';
const LIVE_REFRESH_MS = 100;
const RESEARCH_MS = 300;

export interface BoardPanelOptions {
  extension: vscode.ExtensionContext;
  log: vscode.LogOutputChannel;
  catalog: CatalogReader;
  writeLock: WriteLock;
  vaultLock: SharedLock;
  liveStatus: LiveStatusSource;
  /** Configured phases, read on each use. */
  phases(): readonly Phase[];
  /** Applies this window's own write to the catalog right away (the watcher would catch it too). */
  itemChanged(file: string): Promise<void>;
  /** Card click: opens the detail panel (S-12). */
  openItem?(itemId: string): void;
  /** S-16: the search box's index (`ctx.search`). Without it only metadata matches. */
  search?: Pick<SearchService, 'available' | 'search'>;
  /** S-16: Restore on an archived card. */
  restore?(itemId: string): void;
}

export class BoardPanel implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly warned = new Set<string>();
  private ready = false;
  private disposed = false;
  private liveTimer: ReturnType<typeof setTimeout> | undefined;
  private showArchived = false;
  private lastSearch: { requestId: number; query: string } | undefined;
  private searchSeq = 0;
  private searchTimer: ReturnType<typeof setTimeout> | undefined;

  static create(o: BoardPanelOptions): BoardPanel {
    const root = vscode.Uri.joinPath(o.extension.extensionUri, ...WEBVIEW_DIR);
    const panel = vscode.window.createWebviewPanel(BOARD_VIEW_TYPE, 'AgentDesk Board', vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [root],
    });
    const webview = panel.webview;
    webview.html = buildWebviewHtml({
      cspSource: webview.cspSource,
      scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(root, 'board.js')).toString(),
      styleUri: webview.asWebviewUri(vscode.Uri.joinPath(root, 'board.css')).toString(),
      title: 'AgentDesk Board',
    });
    return new BoardPanel(panel, o);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly o: BoardPanelOptions,
  ) {
    this.disposables.push(
      panel.webview.onDidReceiveMessage((raw: unknown) => this.receive(raw)),
      panel.onDidDispose(() => this.dispose()),
      // Rule 3: catalog events only, no file reads.
      o.catalog.onDidChange((c) => {
        if (c.items || c.projects || c.archivedProjects || c.labels || c.sessions || c.reset) {
          this.refresh();
          this.scheduleSearch();
        }
      }),
      o.liveStatus.onDidChange(() => this.scheduleRefresh()),
      vscode.window.onDidChangeActiveColorTheme(() => this.refresh()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('agentdesk.phases')) this.refresh();
      }),
    );
  }

  get onDidDispose(): vscode.Event<void> {
    return this.panel.onDidDispose;
  }

  reveal(): void {
    this.panel.reveal();
  }

  /** Coalesces bursts of live-status events into one push. */
  private scheduleRefresh(): void {
    if (this.liveTimer || this.disposed) return;
    this.liveTimer = setTimeout(() => {
      this.liveTimer = undefined;
      this.refresh();
    }, LIVE_REFRESH_MS);
  }

  /** Pushes a fresh model once the webview is ready. */
  refresh(): void {
    if (!this.ready || this.disposed) return;
    const { catalog, liveStatus } = this.o;
    const { model, warnings } = buildBoardModel({
      phases: this.o.phases(),
      items: catalog.allItems(),
      includeArchived: this.showArchived,
      project: (slug) => catalog.project(slug) ?? catalog.archivedProject(slug),
      labels: catalog.labels(),
      sessionsOf: (id) => catalog.sessionsOfItem(id),
      statusOf: (id) => liveStatus.statusOf(id),
      theme: themeKind(vscode.window.activeColorTheme.kind),
    });
    for (const w of warnings) {
      if (this.warned.has(w)) continue;
      this.warned.add(w);
      this.o.log.warn(`Board: ${w}`);
    }
    this.post({ type: 'model', model });
  }

  private receive(raw: unknown): void {
    const parsed = parseBoardWebviewMessage(raw);
    if (!parsed.ok) {
      this.o.log.warn(`Board webview sent a malformed message, ignored: ${parsed.error}`);
      return;
    }
    this.handle(parsed.message);
  }

  private handle(msg: BoardWebviewToHost): void {
    switch (msg.type) {
      case 'ready': {
        this.ready = true;
        const filter = parseStoredFilter(this.o.extension.workspaceState.get(FILTER_STATE_KEY));
        this.showArchived = filter.showArchived === true;
        this.post({ type: 'filter', filter });
        void this.o.catalog.ready().then(() => this.refresh());
        return;
      }
      case 'move':
        void this.move(msg.requestId, msg.itemId, msg.columnId);
        return;
      case 'open':
        this.o.openItem?.(msg.itemId);
        return;
      case 'openChat':
        this.openChat(msg.itemId);
        return;
      case 'newSession':
        this.newSession(msg.itemId);
        return;
      case 'filter': {
        void this.o.extension.workspaceState.update(FILTER_STATE_KEY, msg.filter);
        const showArchived = msg.filter.showArchived === true;
        if (showArchived !== this.showArchived) {
          this.showArchived = showArchived;
          this.refresh();
        }
        return;
      }
      case 'search':
        this.lastSearch = msg.query.trim() ? { requestId: msg.requestId, query: msg.query } : undefined;
        if (this.searchTimer) clearTimeout(this.searchTimer);
        this.searchTimer = undefined;
        if (this.lastSearch) this.runSearch(this.lastSearch);
        else this.searchSeq++; // drop answers still in flight
        return;
      case 'restore':
        this.o.restore?.(msg.itemId);
        return;
    }
  }

  /** Reveals or opens the item's most recent session; starts one when it has none. */
  private openChat(itemId: string): void {
    const item = this.o.catalog.item(itemId);
    if (!item) return this.o.log.warn(`Board: ${itemId} is no longer in the catalog, no chat opened`);
    const session = latestSession(this.o.catalog.sessionsOfItem(item.id));
    if (session) void vscode.commands.executeCommand(OPEN_SESSION_COMMAND, session.file);
    else this.newSession(item.id);
  }

  private newSession(itemId: string): void {
    if (!this.o.catalog.item(itemId)) return;
    void vscode.commands.executeCommand(NEW_SESSION_COMMAND, { itemId });
  }

  /** Re-runs the last search after catalog changes (coalesced). */
  private scheduleSearch(): void {
    if (!this.lastSearch || this.searchTimer || this.disposed) return;
    this.searchTimer = setTimeout(() => {
      this.searchTimer = undefined;
      if (this.lastSearch) this.runSearch(this.lastSearch);
    }, RESEARCH_MS);
  }

  private runSearch(req: { requestId: number; query: string }): void {
    const mine = ++this.searchSeq;
    void searchBoard(this.o.catalog, this.o.search, req.query)
      .then(({ itemIds, notReady }) => {
        if (mine === this.searchSeq) this.post({ type: 'searchResult', ...req, itemIds, notReady });
      })
      .catch((err: unknown) => this.o.log.error('Board search failed', err));
  }

  private async move(requestId: number, itemId: string, columnId: string): Promise<void> {
    const fail = (error: string): void => {
      this.post({ type: 'moveResult', requestId, ok: false, error });
      this.refresh();
    };
    const item = this.o.catalog.item(itemId);
    const phase = phaseForColumn(this.o.phases(), columnId);
    if (!item || item.archived) return fail('This work item is no longer on the board.');
    if (!phase) return fail('Cards cannot be dropped on this column.');
    try {
      if (item.phase?.trim().toLowerCase() !== phase.name.toLowerCase()) {
        await setItemPhase(item.file, phase.name, { writeLock: this.o.writeLock, vaultLock: this.o.vaultLock });
        this.o.log.info(`Board: ${itemId} moved to ${phase.name}`);
        await this.o.itemChanged(item.file);
      }
      this.post({ type: 'moveResult', requestId, ok: true });
    } catch (err) {
      const message =
        err instanceof VaultLockedError
          ? `The vault is write-locked, nothing was written. ${err.state.reason}`
          : `Moving the card failed: ${err instanceof Error ? err.message : String(err)}`;
      this.o.log.error(`Board: move of ${itemId} to ${phase.name} failed: ${message}`, err);
      fail(message);
    }
  }

  private post(msg: BoardHostToWebview): void {
    if (!this.disposed) void this.panel.webview.postMessage(msg);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.liveTimer) clearTimeout(this.liveTimer);
    if (this.searchTimer) clearTimeout(this.searchTimer);
    for (const d of this.disposables.splice(0)) d.dispose();
    this.panel.dispose();
  }
}

/** Palette theme kind of a VS Code color theme (board, item panel). */
export function themeKind(kind: vscode.ColorThemeKind): ColorTheme {
  switch (kind) {
    case vscode.ColorThemeKind.Light:
      return 'light';
    case vscode.ColorThemeKind.HighContrast:
      return 'highContrast';
    case vscode.ColorThemeKind.HighContrastLight:
      return 'highContrastLight';
    default:
      return 'dark';
  }
}
