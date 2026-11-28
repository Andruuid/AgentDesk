// Feature registry.
//
// Conflict rule (S-01): every feature is its own module in this folder and
// registers its commands, tree children, watchers etc. in `activate`.
// extension.ts does not grow; a new slice adds its module and ONE line to
// the FEATURES list below (append-only, so parallel lanes merge cleanly).

import * as path from 'node:path';
import * as vscode from 'vscode';
import { LiveStatusRelay } from '../../core/session/liveStatus';
import { SearchService } from '../../core/index/searchService';
import { Catalog } from '../../core/vault/catalog';
import { SharedLock } from '../../core/vault/sharedLock';
import { resolveVaultPath } from '../../core/vault/vaultReader';
import { WriteLock } from '../../core/vault/writeLock';
import { ActiveItem, type ActiveItemService } from '../activeItem';
import { OpenSessions } from '../chat/openSessions';
import { AgentDeskTree } from '../tree/agentDeskTree';
import { SIDEBAR_VIEW_ID, SidebarView, type SidebarHandle } from '../webviews/sidebarView';
import { StatusBus } from '../../core/session/statusBus';
import { archiveFeature } from './archive';
import { boardFeature } from './board';
import { branchDetectionFeature } from './branchDetection';
import { chatFeature } from './chat';
import { contextFilesFeature } from './contextFiles';
import { externalAgentFeature } from './externalAgent';
import { handoffFeature } from './handoff';
import { itemPanelFeature } from './itemPanel';
import { configuredPhases, itemsFeature } from './items';
import { labelsFeature } from './labels';
import { notificationsFeature } from './notifications';
import { projectsFeature } from './projects';
import { repoContextFeature } from './repoContext';
import { searchFeature } from './search';
import { sessionsFeature } from './sessions';
import { settingsFeature } from './settings';
import { sessionStatusFeature } from './sessionStatus';
import { statusBarFeature } from './statusBar';
import { switcherFeature } from './switcher';
import { ticketItemsFeature } from './ticketItems';
import { todayFeature } from './today';
import { treeFilterFeature } from './treeFilter';
import { vaultFolderFeature } from './vaultFolder';
import { vaultGuardFeature } from './vaultGuard';
import { vaultWatcherFeature } from './vaultWatcher';

/** Shared services handed to every feature. Extend by adding fields, never by globals. */
export interface FeatureContext {
  readonly extension: vscode.ExtensionContext;
  /** The "AgentDesk" output channel. */
  readonly log: vscode.LogOutputChannel;
  readonly tree: AgentDeskTree;
  /** Current vault root from `agentdesk.vaultPath` (default resolved). Read it on each use. */
  vaultRoot(): string;
  /** Fires after `agentdesk.vaultPath` changed. The tree is already refreshed. */
  readonly onDidChangeVaultRoot: vscode.Event<string>;
  /**
   * Vault write lock, driven by the git-guard (S-02). Starts locked until the
   * first check passes. Call `writeLock.assertWritable()` before every vault write.
   */
  readonly writeLock: WriteLock;
  /**
   * Cross-window lock `<globalStorage>/runtime/vault.lock` (S-03). Use
   * `vaultLock.withLock` for read-modify-write of shared vault files.
   */
  readonly vaultLock: SharedLock;
  /** Fires after this window wrote or removed a project (the git-guard re-checks repos[]). */
  readonly onDidChangeProjects: vscode.Event<void>;
  /** Call after writing project.md files; rescans the catalog, refreshes the tree and fires onDidChangeProjects. */
  projectsChanged(): void;
  /**
   * In-memory catalog of vault front-matter (S-04, performance rule 3). Read
   * projects (later items, sessions) from here, never from disk; `await
   * catalog.ready()` first. Kept live by the vaultWatcher feature; the tree
   * refreshes on every `catalog.onDidChange`.
   */
  readonly catalog: Catalog;
  /** Chat sessions open in a panel in this window (S-19). */
  readonly openSessions: OpenSessions;
  /**
   * Active work item of this workspace (S-09), persisted in workspaceState.
   * `get()` + `onDidChange` for consumers (S-20 default item), `set()` for
   * S-29 (branch detection) and the status bar.
   */
  readonly activeItem: ActiveItemService;
  /**
   * Live session status (`running` / `needs-input`) from all windows (S-11
   * interface). Idle for everything until S-21 calls
   * `liveStatus.provide(statusBus)`. Board (later tree, Today) read
   * `statusOf(sessionId)` and re-render on `onDidChange`.
   */
  readonly liveStatus: LiveStatusRelay;
  /**
   * In-window status bus (S-21). Chat panels report their sessions' status
   * here (`set` / `remove`); the sessionStatus feature publishes it to the
   * other windows, merges theirs in and provides it to `liveStatus`. Use
   * `ownerOf` / `all` / `onDidChangeLocal` beyond the LiveStatusSource shape.
   */
  readonly statusBus: StatusBus;
  /**
   * The AgentDesk sidebar (a webview view rendering the `tree` data model;
   * S-21 sets its badge). Filter state reaches it through `tree.setFilter`.
   */
  readonly sidebar: SidebarHandle;
  /**
   * Full-text search with filter syntax (S-34, core/index/queryParser.ts),
   * provided by the search feature: `search.search('label:backend rounding')`.
   * For the board search (S-16) and the tree filter.
   */
  readonly search: SearchService;
}

export interface Feature {
  readonly id: string;
  activate(ctx: FeatureContext): void | Promise<void>;
}

// One feature per line, append-only (keeps parallel lanes merge-friendly).
const FEATURES: readonly Feature[] = [
  projectsFeature,
  vaultGuardFeature,
  vaultWatcherFeature,
  chatFeature,
  itemsFeature,
  vaultFolderFeature,
  sessionsFeature,
  labelsFeature,
  statusBarFeature,
  boardFeature,
  sessionStatusFeature,
  notificationsFeature,
  itemPanelFeature,
  contextFilesFeature,
  archiveFeature,
  todayFeature,
  repoContextFeature,
  ticketItemsFeature,
  branchDetectionFeature,
  switcherFeature,
  handoffFeature,
  searchFeature,
  treeFilterFeature,
  externalAgentFeature,
  settingsFeature,
];

export async function activateFeatures(extension: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('AgentDesk', { log: true });
  const tree = new AgentDeskTree(log);
  const vaultChanged = new vscode.EventEmitter<string>();
  const projectsChanged = new vscode.EventEmitter<void>();
  const vaultRoot = (): string =>
    resolveVaultPath(vscode.workspace.getConfiguration('agentdesk').get<string>('vaultPath'));
  const catalog = new Catalog((message, err) => log.error(message, err));
  const catalogListener = catalog.onDidChange(() => tree.refresh());
  const activeItem = new ActiveItem(extension.workspaceState, catalog);
  const liveStatus = new LiveStatusRelay();
  const statusBus = new StatusBus(windowFolderName());
  const writeLock = new WriteLock();
  const sidebar = new SidebarView({
    extension,
    log,
    tree,
    catalog,
    statusBus,
    writeLock,
    vaultRoot,
    phases: () => configuredPhases(),
  });

  extension.subscriptions.push(
    log,
    tree,
    vaultChanged,
    projectsChanged,
    activeItem,
    liveStatus,
    statusBus,
    { dispose: () => (catalogListener.dispose(), catalog.dispose()) },
    sidebar,
    vscode.window.registerWebviewViewProvider(SIDEBAR_VIEW_ID, sidebar, {
      webviewOptions: { retainContextWhenHidden: false },
    }),
    vscode.commands.registerCommand('agentdesk.refreshTree', () => {
      void catalog.refresh();
      tree.refresh();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('agentdesk.vaultPath')) return;
      tree.refresh();
      vaultChanged.fire(vaultRoot());
    }),
  );

  const ctx: FeatureContext = {
    extension,
    log,
    tree,
    vaultRoot,
    onDidChangeVaultRoot: vaultChanged.event,
    writeLock,
    vaultLock: new SharedLock(path.join(extension.globalStorageUri.fsPath, 'runtime', 'vault.lock')),
    onDidChangeProjects: projectsChanged.event,
    projectsChanged: () => {
      // The watcher would catch the write too; the rescan makes it immediate.
      void catalog.refresh().then(() => projectsChanged.fire());
      tree.refresh();
    },
    catalog,
    openSessions: new OpenSessions(),
    activeItem,
    liveStatus,
    statusBus,
    sidebar,
    search: new SearchService(),
  };

  for (const feature of FEATURES) {
    try {
      await feature.activate(ctx);
    } catch (err) {
      log.error(`Feature "${feature.id}" failed to activate`, err);
    }
  }
  log.info(`Activated; vault at ${vaultRoot()}`);
}

/** How other windows name this one (S-21): its first folder, else the workspace name. */
function windowFolderName(): string {
  return vscode.workspace.workspaceFolders?.[0]?.name ?? vscode.workspace.name ?? 'a window without a folder';
}
