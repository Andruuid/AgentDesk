// Work item detail panel (S-12). One panel per item; the feature module
// (features/itemPanel.ts) keeps them by item id and reveals an open one.
// Every inbound message goes through the zod guard.
//
// Two refresh paths (performance rules 3 and 7):
// - catalog / live-status / theme changes rebuild the view from the catalog
//   plus the cached item files (no disk read);
// - a change to this item's `item.md`, `handoff.md` or `context/` (a watcher
//   on the item folder, plus saves of `item.md` in this window) re-reads the
//   files once (readItemFiles), coalesced.
// The catalog alone is not enough: a body-only edit of `item.md` leaves the
// front-matter, and so the catalog, unchanged; context/ is not cataloged.
//
// Later slices append here: S-13 context-file actions and pins, S-14 drop,
// S-26 handoff / Continue / files touched.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { affectsItemFiles, buildItemView, readItemFiles, type ItemFiles } from '../../core/item/itemDetails';
import type { LiveStatusSource } from '../../core/session/liveStatus';
import type { CatalogReader } from '../../core/vault/catalog';
import { itemLabel } from '../../core/vault/itemRepo';
import { pathKey } from '../../core/vault/sessionRepo';
import { type ItemHostToWebview, type ItemWebviewToHost, parseItemWebviewMessage } from '../../shared/protocol/item';
import { insertAtCursor, type LastEditorTracker } from '../chat/insertAtCursor';
import { OPEN_SESSION_COMMAND } from '../tree/nodes/sessionNode';
import { themeKind } from './boardPanel';
import { buildWebviewHtml } from './webviewHtml';

export const ITEM_VIEW_TYPE = 'agentdesk.item';
const WEBVIEW_DIR = ['dist', 'webview'];
const COALESCE_MS = 100;

export interface ItemPanelOptions {
  extension: vscode.ExtensionContext;
  log: vscode.LogOutputChannel;
  catalog: CatalogReader;
  liveStatus: LiveStatusSource;
  editors: LastEditorTracker;
}

export class ItemPanel implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private files: ItemFiles | undefined;
  private ready = false;
  private disposed = false;
  private gone = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private rereadFiles = false;
  private reading: Promise<void> | undefined;

  static create(itemId: string, o: ItemPanelOptions): ItemPanel {
    const root = vscode.Uri.joinPath(o.extension.extensionUri, ...WEBVIEW_DIR);
    const panel = vscode.window.createWebviewPanel(
      ITEM_VIEW_TYPE,
      titleOf(o.catalog, itemId),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [root],
        retainContextWhenHidden: false,
      },
    );
    const webview = panel.webview;
    webview.html = buildWebviewHtml({
      cspSource: webview.cspSource,
      scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(root, 'item.js')).toString(),
      styleUri: webview.asWebviewUri(vscode.Uri.joinPath(root, 'item.css')).toString(),
      title: 'AgentDesk Work Item',
    });
    return new ItemPanel(panel, itemId, o);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    readonly itemId: string,
    private readonly o: ItemPanelOptions,
  ) {
    panel.iconPath = new vscode.ThemeIcon('note');
    this.disposables.push(
      panel.webview.onDidReceiveMessage((raw: unknown) => this.receive(raw)),
      panel.onDidDispose(() => this.dispose()),
      o.catalog.onDidChange((c) => {
        if (c.reset || c.projects || c.labels) return this.schedule(c.reset);
        if (c.items && [...c.items.added, ...c.items.changed, ...c.items.removed].includes(itemId)) {
          return this.schedule(true);
        }
        if (c.sessions) this.schedule(false);
      }),
      o.liveStatus.onDidChange(() => this.schedule(false)),
      vscode.window.onDidChangeActiveColorTheme(() => this.schedule(false)),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        const item = o.catalog.item(itemId);
        if (item && pathKey(doc.uri.fsPath) === pathKey(item.file)) this.schedule(true);
      }),
    );
    this.watchFolder();
  }

  get onDidDispose(): vscode.Event<void> {
    return this.panel.onDidDispose;
  }

  reveal(): void {
    this.panel.reveal();
  }

  /** Watches `item.md`, `handoff.md` and `context/` of this item (the catalog ignores the latter two). */
  private watchFolder(): void {
    const item = this.o.catalog.item(this.itemId);
    if (!item) return;
    try {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(vscode.Uri.file(item.dir), '{item.md,handoff.md,context,context/*}'),
      );
      const onEvent = (uri: vscode.Uri): void => {
        if (affectsItemFiles(item.dir, uri.fsPath)) this.schedule(true);
      };
      this.disposables.push(
        watcher,
        watcher.onDidCreate(onEvent),
        watcher.onDidChange(onEvent),
        watcher.onDidDelete(onEvent),
      );
    } catch (err) {
      this.o.log.error(`Item panel: cannot watch ${item.dir}; the panel refreshes on catalog changes only`, err);
    }
  }

  /** Coalesces bursts into one push; `files` asks for a re-read of the item files first. */
  private schedule(files: boolean): void {
    if (this.disposed) return;
    if (files) this.rereadFiles = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, COALESCE_MS);
  }

  private async refresh(): Promise<void> {
    if (!this.ready || this.disposed) return;
    if (this.reading) return void this.reading.then(() => this.schedule(false));
    const { catalog, liveStatus } = this.o;
    const item = catalog.item(this.itemId);
    if (!item) {
      if (!this.gone) this.post({ type: 'gone' });
      this.gone = true;
      this.panel.title = 'Work item removed';
      return;
    }
    this.gone = false;
    if (!this.files || this.rereadFiles) {
      this.rereadFiles = false;
      this.reading = readItemFiles(item).then((f) => {
        for (const w of f.warnings) this.o.log.warn(`Item panel: ${w}`);
        this.files = f;
      });
      try {
        await this.reading;
      } finally {
        this.reading = undefined;
      }
      if (this.disposed) return;
    }
    const view = buildItemView({
      item,
      project: catalog.project(item.projectSlug),
      labels: catalog.labels(),
      sessions: catalog.sessionsOfItem(item.id),
      statusOf: (id) => liveStatus.statusOf(id),
      files: this.files!,
      theme: themeKind(vscode.window.activeColorTheme.kind),
    });
    this.panel.title = titleOf(catalog, this.itemId);
    this.post({ type: 'view', view });
  }

  private receive(raw: unknown): void {
    const parsed = parseItemWebviewMessage(raw);
    if (!parsed.ok) {
      this.o.log.warn(`Item webview sent a malformed message, ignored: ${parsed.error}`);
      return;
    }
    this.handle(parsed.message);
  }

  private handle(msg: ItemWebviewToHost): void {
    switch (msg.type) {
      case 'ready':
        this.ready = true;
        void this.o.catalog.ready().then(() => this.refresh());
        return;
      case 'openSession': {
        // Only sessions of this item: the path comes from the webview.
        const session = this.o.catalog.sessionsOfItem(this.itemId).find((s) => pathKey(s.file) === pathKey(msg.file));
        if (!session) {
          this.o.log.warn(`Item panel: ${msg.file} is not a session of ${this.itemId}, not opened`);
          return;
        }
        void vscode.commands.executeCommand(OPEN_SESSION_COMMAND, session.file);
        return;
      }
      case 'editNotes':
        void this.editNotes();
        return;
      case 'copyCode':
        void vscode.env.clipboard.writeText(msg.code);
        return;
      case 'insertCode':
        void insertAtCursor(this.o.editors, msg.code).then(
          (ok) => {
            if (!ok)
              void vscode.window.showInformationMessage('AgentDesk: open a text editor to insert the code into.');
          },
          (err: unknown) => this.o.log.error('Item panel: Insert at Cursor failed', err),
        );
        return;
    }
  }

  private async editNotes(): Promise<void> {
    const item = this.o.catalog.item(this.itemId);
    if (!item) return;
    try {
      await vscode.window.showTextDocument(vscode.Uri.file(item.file), {
        preview: false,
        viewColumn: vscode.ViewColumn.Beside,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.o.log.error(`Item panel: cannot open ${item.file}`, err);
      void vscode.window.showErrorMessage(`AgentDesk: cannot open ${path.basename(item.file)}. ${message}`);
    }
  }

  private post(msg: ItemHostToWebview): void {
    if (!this.disposed) void this.panel.webview.postMessage(msg);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    for (const d of this.disposables.splice(0)) d.dispose();
    this.panel.dispose();
  }
}

function titleOf(catalog: CatalogReader, itemId: string): string {
  const item = catalog.item(itemId);
  return item ? itemLabel(item) : itemId;
}
