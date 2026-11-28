// Archive, restore and auto-archive (S-15).
//
// - The "Archive" root node (order 90) lists archived projects, items and
//   sessions from the catalog (archiveNode.ts); the normal tree hides them.
// - "Archive" on project / item / session nodes, "Restore" on archived ones.
//   Both accept a node or, for the board (S-16), a work item id string.
//   Moves run under the cross-window vault lock (core/vault/archiveRepo).
//   Anything with a live session (any window) or a session open in a chat
//   panel here is refused. Restoring into an archived item or project offers
//   to restore that first.
// - Auto-archive: Done items older than `agentdesk.autoArchiveDays` once a
//   day (on activation, when the vault becomes writable, hourly check),
//   with an Undo that restores the batch (core/workflow/autoArchive).

import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  RestoreParentError,
  archive,
  findLiveSession,
  isInArchive,
  restore,
  type ArchiveTarget,
  type LiveScope,
  type MoveResult,
} from '../../core/vault/archiveRepo';
import { itemLabel, type ItemEntry } from '../../core/vault/itemRepo';
import { pathKey, type SessionEntry } from '../../core/vault/sessionRepo';
import {
  AUTO_ARCHIVE_STATE_FILE,
  autoArchiveCandidates,
  readLastRunFile,
  resolveAutoArchiveDays,
  runAutoArchive,
  writeLastRunFile,
} from '../../core/workflow/autoArchive';
import { ROOT_KIND, type AgentDeskNode } from '../tree/agentDeskTree';
import { ArchiveGroupNode, ArchiveRootNode, ArchivedItemNode, ArchivedSessionNode } from '../tree/nodes/archiveNode';
import { ItemNode } from '../tree/nodes/itemNode';
import { MessageNode } from '../tree/nodes/messageNode';
import { ProjectNode } from '../tree/nodes/projectNode';
import { SessionNode } from '../tree/nodes/sessionNode';
import type { Feature, FeatureContext } from './index';
import { configuredPhases, deps, pickItem, showLocked, write } from './items';

export const ARCHIVE_COMMAND = 'agentdesk.archive';
export const RESTORE_COMMAND = 'agentdesk.restore';
export const RUN_AUTO_ARCHIVE_COMMAND = 'agentdesk.runAutoArchive';

const CHECK_INTERVAL_MS = 60 * 60 * 1000;

export const archiveFeature: Feature = {
  id: 'archive',
  activate(ctx) {
    const stateFile = path.join(ctx.extension.globalStorageUri.fsPath, 'runtime', AUTO_ARCHIVE_STATE_FILE);
    let running = false;
    const daily = async (force = false): Promise<void> => {
      if (running) return;
      running = true;
      try {
        await autoArchiveOnce(ctx, stateFile, force);
      } catch (err) {
        ctx.log.error('Auto-archive failed', err);
      } finally {
        running = false;
      }
    };
    const timer = setInterval(() => void daily(), CHECK_INTERVAL_MS);
    const lockListener = ctx.writeLock.onDidChange((s) => {
      if (!s.locked) void daily();
    });

    ctx.extension.subscriptions.push(
      ctx.tree.registerChildren(
        ROOT_KIND,
        async () => {
          await ctx.catalog.ready();
          return ctx.catalog.vaultExists ? [new ArchiveRootNode()] : [];
        },
        90,
      ),
      ctx.tree.registerChildren(ArchiveRootNode.kind, () => archiveGroups(ctx)),
      ctx.tree.registerChildren(ArchiveGroupNode.kind, (parent) =>
        parent instanceof ArchiveGroupNode ? groupChildren(ctx, parent) : [],
      ),
      ctx.tree.registerChildren(ArchivedItemNode.kind, async (parent) => {
        if (!(parent instanceof ArchivedItemNode)) return [];
        await ctx.catalog.ready();
        return ctx.catalog.sessionsOfItem(parent.entry.id).map((s) => new ArchivedSessionNode(s));
      }),
      vscode.commands.registerCommand(ARCHIVE_COMMAND, (arg?: unknown) => archiveCommand(ctx, arg)),
      vscode.commands.registerCommand(RESTORE_COMMAND, (arg?: unknown) => restoreCommand(ctx, arg)),
      vscode.commands.registerCommand(RUN_AUTO_ARCHIVE_COMMAND, () => daily(true)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('agentdesk.autoArchiveDays')) void daily();
      }),
      { dispose: () => (clearInterval(timer), lockListener.dispose()) },
    );
    void ctx.catalog.ready().then(() => daily());
  },
};

// ---------------------------------------------------------------- tree

async function archiveGroups(ctx: FeatureContext): Promise<AgentDeskNode[]> {
  await ctx.catalog.ready();
  const c = ctx.catalog;
  const slugs = new Set(c.archivedProjects().map((p) => p.slug));
  for (const item of c.allItems()) if (item.archived) slugs.add(item.projectSlug);
  let inbox = false;
  for (const s of c.allSessions()) {
    if (!s.archived) continue;
    if (!s.itemId) inbox = true;
    else if (!c.item(s.itemId)?.archived) slugs.add(s.itemId.slice(0, s.itemId.indexOf('/')));
  }
  const groups = [...slugs]
    .map((slug) => new ArchiveGroupNode(slug, c.archivedProject(slug), c.project(slug)))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
  const nodes: AgentDeskNode[] = inbox ? [new ArchiveGroupNode(undefined, undefined, undefined), ...groups] : groups;
  return nodes.length ? nodes : [new MessageNode('Nothing archived yet', 'info')];
}

async function groupChildren(ctx: FeatureContext, group: ArchiveGroupNode): Promise<AgentDeskNode[]> {
  await ctx.catalog.ready();
  const c = ctx.catalog;
  if (group.slug === undefined)
    return c
      .inboxSessions()
      .filter((s) => s.archived)
      .map((s) => new ArchivedSessionNode(s));
  const phases = configuredPhases();
  const labels = c.labels();
  const items = c
    .itemsOf(group.slug)
    .filter((i) => i.archived)
    .map((i) => new ArchivedItemNode(i, phases, labels));
  const prefix = `${group.slug}/`;
  const sessions: AgentDeskNode[] = [];
  for (const s of c.allSessions()) {
    if (!s.archived || !s.itemId?.startsWith(prefix)) continue;
    const item = c.item(s.itemId);
    if (item?.archived) continue; // shown under its archived item
    sessions.push(new ArchivedSessionNode(s, item ? itemLabel(item) : s.itemId.slice(prefix.length)));
  }
  return [...items, ...sessions];
}

// ---------------------------------------------------------------- commands

interface Resolved {
  readonly target: ArchiveTarget;
  readonly scope: LiveScope;
  /** Folder or file that moves (for the open-panel check). */
  readonly path: string;
  readonly label: string;
}

function forProject(ctx: FeatureContext, slug: string, name: string, archived: boolean): Resolved {
  const base = archived ? path.join(ctx.vaultRoot(), 'archive') : ctx.vaultRoot();
  return {
    target: { kind: 'project', slug },
    scope: { kind: 'project', slug },
    path: path.join(base, 'projects', slug),
    label: `project "${name}"`,
  };
}

function forItem(item: ItemEntry): Resolved {
  return {
    target: { kind: 'item', projectSlug: item.projectSlug, folder: item.folder },
    scope: { kind: 'item', id: item.id },
    path: item.dir,
    label: `"${itemLabel(item)}"`,
  };
}

function forSession(s: SessionEntry): Resolved {
  return {
    target: { kind: 'session', file: s.file },
    scope: { kind: 'session', id: s.id },
    path: s.file,
    label: `session "${s.title}"`,
  };
}

async function archiveCommand(ctx: FeatureContext, arg: unknown): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  await ctx.catalog.ready();
  const root = ctx.vaultRoot();
  let r: Resolved | undefined;
  if (arg instanceof ProjectNode) r = forProject(ctx, arg.entry.slug, arg.entry.name, false);
  else if (arg instanceof ItemNode) r = forItem(arg.entry);
  else if (arg instanceof SessionNode) r = forSession(arg.entry);
  else {
    const item = typeof arg === 'string' ? ctx.catalog.item(arg) : await pickItem(ctx, 'Archive');
    if (item && !item.archived && !isInArchive(root, item.dir)) r = forItem(item);
  }
  if (!r || refuse(ctx, r, 'archive')) return;
  if (r.target.kind === 'project') {
    const count = ctx.catalog.itemsOf(r.target.slug).filter((i) => !i.archived).length;
    const ok = await vscode.window.showWarningMessage(
      `Archive the ${r.label} with its ${count} work item${count === 1 ? '' : 's'}?`,
      { modal: true, detail: "It moves to the vault's archive/ folder and can be restored from the Archive node." },
      'Archive',
    );
    if (ok !== 'Archive') return;
  }
  const resolved = r;
  await write(ctx, 'Archive', async () => {
    const result = await archive(root, resolved.target, deps(ctx));
    await afterMove(ctx, [result]);
    void vscode.window.showInformationMessage(`AgentDesk: archived the ${resolved.label}.`, 'Undo').then((choice) => {
      if (choice === 'Undo') void restoreMany(ctx, [result], 'Undo Archive');
    });
  });
}

async function restoreCommand(ctx: FeatureContext, arg: unknown): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  await ctx.catalog.ready();
  let r: Resolved | undefined;
  if (arg instanceof ArchiveGroupNode && arg.archivedProject && arg.slug) {
    r = forProject(ctx, arg.slug, arg.archivedProject.name, true);
  } else if (arg instanceof ArchivedItemNode) r = forItem(arg.entry);
  else if (arg instanceof ArchivedSessionNode) r = forSession(arg.entry);
  else {
    const item = typeof arg === 'string' ? ctx.catalog.item(arg) : await pickArchived(ctx);
    if (item?.archived) r = forItem(item);
  }
  if (!r || refuse(ctx, r, 'restore')) return;
  const resolved = r;
  await write(ctx, 'Restore', async () => {
    const result = await restoreWithParents(ctx, resolved.target);
    if (result) void vscode.window.showInformationMessage(`AgentDesk: restored the ${resolved.label}.`);
  });
}

/** Restores `target`; when its item or project is archived, offers to restore that first. */
async function restoreWithParents(ctx: FeatureContext, target: ArchiveTarget): Promise<MoveResult | undefined> {
  const root = ctx.vaultRoot();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await restore(root, target, deps(ctx));
      await afterMove(ctx, [result]);
      return result;
    } catch (err) {
      if (!(err instanceof RestoreParentError) || !err.parent) throw err;
      const what = err.parent.kind === 'project' ? 'Restore the Project Too' : 'Restore the Work Item Too';
      const ok = await vscode.window.showWarningMessage(err.message, { modal: true }, what);
      if (ok !== what) return undefined;
      if (!(await restoreWithParents(ctx, err.parent))) return undefined;
    }
  }
  return undefined;
}

/** Restores a batch (Undo) under one lock; reports failures together. */
async function restoreMany(ctx: FeatureContext, results: readonly MoveResult[], what: string): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const root = ctx.vaultRoot();
  await write(ctx, what, async () => {
    const failures: string[] = [];
    const done = await ctx.vaultLock.withLock(async () => {
      const out: MoveResult[] = [];
      for (const r of [...results].reverse()) {
        try {
          out.push(await restore(root, r.target, deps(ctx), { locked: true }));
        } catch (err) {
          failures.push(`${path.basename(r.to)}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return out;
    });
    await afterMove(ctx, done);
    if (failures.length) {
      ctx.log.error(`${what}: ${failures.join('; ')}`);
      void vscode.window.showErrorMessage(
        `AgentDesk: ${what} could not restore ${failures.length}: ${failures.join('; ')}`,
      );
    }
  });
}

/** Feeds moves to the catalog at once (the watcher would follow ~0.5 s later) and logs warnings. */
async function afterMove(ctx: FeatureContext, results: readonly MoveResult[]): Promise<void> {
  for (const r of results) {
    ctx.log.info(`Moved ${r.from} → ${r.to}`);
    for (const w of r.warnings) ctx.log.warn(w);
  }
  if (!results.length) return;
  await ctx.catalog.applyChanges(
    results.flatMap((r) => [
      { path: r.from, kind: 'deleted' as const },
      { path: r.to, kind: 'created' as const },
    ]),
  );
}

/** Shows why `r` can't move (a live session, or one open in a chat panel here); true when refused. */
function refuse(ctx: FeatureContext, r: Resolved, verb: 'archive' | 'restore'): boolean {
  const reason = blocker(ctx, r.scope, r.path);
  if (!reason) return false;
  void vscode.window.showWarningMessage(`AgentDesk: can't ${verb} the ${r.label}: ${reason}`);
  return true;
}

function blocker(ctx: FeatureContext, scope: LiveScope, movedPath: string): string | undefined {
  const live = findLiveSession(scope, ctx.statusBus.all(), ctx.catalog.allSessions());
  if (live) {
    const entry = ctx.statusBus.entry(live.sessionId);
    const title = live.title ?? ctx.catalog.sessionById(live.sessionId)?.title ?? 'a session';
    const where = entry && !entry.local ? ` in the window "${entry.folder}"` : '';
    return `"${title}" is ${entry?.status === 'needs-input' ? 'waiting for input' : 'running'}${where}. Wait until it is done.`;
  }
  const key = pathKey(movedPath);
  const open = ctx.openSessions
    .all()
    .find((o) => o.file && (pathKey(o.file) === key || pathKey(o.file).startsWith(key + path.sep)));
  if (open)
    return `"${ctx.catalog.sessionById(open.sessionId)?.title ?? open.file}" is open in a chat panel. Close it first.`;
  return undefined;
}

async function pickArchived(ctx: FeatureContext): Promise<ItemEntry | undefined> {
  const items = ctx.catalog.allItems().filter((i) => i.archived);
  if (!items.length) {
    void vscode.window.showInformationMessage('AgentDesk: there are no archived work items.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    items.map((i) => ({
      label: itemLabel(i),
      description:
        ctx.catalog.project(i.projectSlug)?.name ?? ctx.catalog.archivedProject(i.projectSlug)?.name ?? i.projectSlug,
      item: i,
    })),
    { title: 'AgentDesk: Restore…', matchOnDescription: true },
  );
  return picked?.item;
}

// ---------------------------------------------------------------- auto-archive

async function autoArchiveOnce(ctx: FeatureContext, stateFile: string, force: boolean): Promise<void> {
  const days = resolveAutoArchiveDays(vscode.workspace.getConfiguration('agentdesk').get<unknown>('autoArchiveDays'));
  if (days === 0) {
    if (force)
      void vscode.window.showInformationMessage('AgentDesk: auto-archive is off (agentdesk.autoArchiveDays is 0).');
    return;
  }
  if (!ctx.writeLock.isWritable) {
    if (force) showLocked(ctx);
    return;
  }
  await ctx.catalog.ready();
  if (!ctx.catalog.vaultExists) return;
  const root = ctx.vaultRoot();
  const result = await runAutoArchive(
    {
      lock: ctx.vaultLock,
      readLastRun: () => readLastRunFile(stateFile),
      writeLastRun: (ms) => writeLastRunFile(stateFile, ms),
      candidates: () =>
        autoArchiveCandidates(ctx.catalog.allItems(), {
          days,
          phases: configuredPhases(),
          now: Date.now(),
          isBlocked: (item) =>
            isInArchive(root, item.dir) || blocker(ctx, { kind: 'item', id: item.id }, item.dir) !== undefined,
        }),
      archive: (item) =>
        archive(root, { kind: 'item', projectSlug: item.projectSlug, folder: item.folder }, deps(ctx), {
          locked: true,
        }),
      now: Date.now,
    },
    force,
  );
  if (!result.ran) return;
  await afterMove(ctx, result.archived);
  for (const f of result.failed) {
    ctx.log.warn(`Auto-archive: ${f.item.id}: ${f.error instanceof Error ? f.error.message : String(f.error)}`);
  }
  const n = result.archived.length;
  ctx.log.info(`Auto-archive: archived ${n} work item(s) in Done for more than ${days} days.`);
  if (!n) {
    if (force)
      void vscode.window.showInformationMessage(`AgentDesk: no work item has been in Done for more than ${days} days.`);
    return;
  }
  // Not awaited: an unanswered notification must not hold up the next check.
  void vscode.window
    .showInformationMessage(
      `AgentDesk: archived ${n} work item${n === 1 ? '' : 's'} in Done for more than ${days} day${days === 1 ? '' : 's'}.`,
      'Undo',
    )
    .then((choice) => {
      if (choice === 'Undo') void restoreMany(ctx, result.archived, 'Undo Auto-Archive');
    });
}
