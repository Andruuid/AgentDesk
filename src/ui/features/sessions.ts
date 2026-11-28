// Sessions in the tree (S-19): saved sessions under each work item and the
// Inbox, newest first, from the catalog (front-matter only, performance
// rule 3), plus "Rename Session" and "Move to Work Item…". An open session
// is renamed / moved through its panel (ctx.openSessions), so the panel
// keeps saving to the new path; a closed one is edited on disk. S-21 adds
// "Mark as Done" (tree and chat title bar). S-23 adds "Reveal Files Touched"
// (a QuickPick of the session's files touched → diff against the pre-edit
// snapshot) and registers the `agentdesk-snapshot:` content provider.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { TouchedFiles } from '../../core/session/filesTouched';
import { itemLabel } from '../../core/vault/itemRepo';
import { inboxSessionsDir, itemSessionsDir, type SessionEntry } from '../../core/vault/sessionRepo';
import { LockTimeoutError } from '../../core/vault/sharedLock';
import { VaultWriteError } from '../../core/vault/vaultWriter';
import { VaultLockedError } from '../../core/vault/writeLock';
import { itemPlace } from '../chat/sessionContext';
import { editClosedSession, type PersistenceDeps } from '../chat/sessionPersistence';
import { openTouchedFile, registerSnapshotProvider, snapshotStoreFor } from '../diff/snapshotContentProvider';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { InboxNode } from '../tree/nodes/inboxNode';
import { ItemNode } from '../tree/nodes/itemNode';
import { SessionNode } from '../tree/nodes/sessionNode';
import { inboxCwd, pickSessionFile } from './chat';
import type { Feature, FeatureContext } from './index';

export const RENAME_SESSION_COMMAND = 'agentdesk.renameSession';
export const MOVE_SESSION_COMMAND = 'agentdesk.moveSession';
export const MARK_SESSION_DONE_COMMAND = 'agentdesk.markSessionDone';
export const REVEAL_FILES_TOUCHED_COMMAND = 'agentdesk.revealFilesTouched';

export const sessionsFeature: Feature = {
  id: 'sessions',
  activate(ctx) {
    const nodes = (list: readonly SessionEntry[]): SessionNode[] =>
      list.filter((s) => !s.archived).map((s) => new SessionNode(s));
    ctx.extension.subscriptions.push(
      ctx.tree.registerChildren(
        ItemNode.kind,
        async (parent) => {
          if (!(parent instanceof ItemNode)) return [];
          await ctx.catalog.ready();
          return nodes(ctx.catalog.sessionsOfItem(parent.entry.id));
        },
        50,
        (parent) => parent instanceof ItemNode && ctx.catalog.sessionsOfItem(parent.entry.id).some((s) => !s.archived),
      ),
      ctx.tree.registerChildren(
        InboxNode.kind,
        async () => {
          await ctx.catalog.ready();
          return nodes(ctx.catalog.inboxSessions());
        },
        50,
        () => ctx.catalog.inboxSessions().some((s) => !s.archived),
      ),
      vscode.commands.registerCommand(RENAME_SESSION_COMMAND, (node?: AgentDeskNode) => renameSession(ctx, node)),
      vscode.commands.registerCommand(MOVE_SESSION_COMMAND, (node?: AgentDeskNode) => moveSession(ctx, node)),
      vscode.commands.registerCommand(MARK_SESSION_DONE_COMMAND, (node?: unknown) => markDone(ctx, node)),
      registerSnapshotProvider(snapshotStoreFor(ctx.extension, ctx.log)),
      vscode.commands.registerCommand(REVEAL_FILES_TOUCHED_COMMAND, (node?: AgentDeskNode) =>
        revealFilesTouched(ctx, node),
      ),
    );
  },
};

async function sessionOf(
  ctx: FeatureContext,
  node: AgentDeskNode | undefined,
  verb: string,
): Promise<SessionEntry | undefined> {
  if (node instanceof SessionNode) return node.entry;
  const file = await pickSessionFile(ctx, `AgentDesk: ${verb}`);
  return file ? ctx.catalog.sessionByFile(file) : undefined;
}

async function renameSession(ctx: FeatureContext, node?: AgentDeskNode): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const entry = await sessionOf(ctx, node, 'Rename Session');
  if (!entry) return;
  const title = await vscode.window.showInputBox({
    title: 'AgentDesk: Rename Session',
    prompt: 'New title (the file is renamed to match; automatic titles stop for this session)',
    value: entry.title,
    ignoreFocusOut: true,
    validateInput: (v) => (/[\p{L}\p{N}]/u.test(v) ? undefined : 'Use at least one letter or digit.'),
  });
  if (title === undefined || !title.trim()) return;
  const t = title.trim();
  await write(ctx, 'Rename Session', async () => {
    const open = ctx.openSessions.get(entry.id);
    if (open?.file) return open.rename(t);
    await editClosedSession(entry.file, deps(ctx), (doc) => {
      doc.meta.title = t;
      doc.meta.titleSource = 'manual';
    });
  });
}

async function moveSession(ctx: FeatureContext, node?: AgentDeskNode): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const entry = await sessionOf(ctx, node, 'Move to Work Item');
  if (!entry) return;
  await ctx.catalog.ready();
  type Target = vscode.QuickPickItem & { dir: string; itemId: string | undefined };
  const targets: Target[] = [];
  if (entry.itemId !== undefined) {
    targets.push({ label: '$(inbox) Inbox', dir: inboxSessionsDir(ctx.vaultRoot()), itemId: undefined });
  }
  for (const item of ctx.catalog.allItems()) {
    if (item.archived || item.warning || item.id === entry.itemId) continue;
    targets.push({
      label: itemLabel(item),
      description: `${ctx.catalog.project(item.projectSlug)?.name ?? item.projectSlug} · ${item.phase ?? 'no phase'}`,
      dir: itemSessionsDir(item.dir),
      itemId: item.id,
    });
  }
  if (!targets.length) {
    void vscode.window.showInformationMessage('AgentDesk: there is no other work item to move this session to.');
    return;
  }
  const picked = await vscode.window.showQuickPick(targets, {
    title: `AgentDesk: Move "${entry.title}" to Work Item…`,
    matchOnDescription: true,
  });
  if (!picked) return;
  await write(ctx, 'Move to Work Item', async () => {
    const open = ctx.openSessions.get(entry.id);
    if (open?.file) return open.moveTo(picked.dir, picked.itemId);
    await editClosedSession(
      entry.file,
      deps(ctx),
      (doc) => {
        if (picked.itemId) doc.meta.workItem = picked.itemId;
        else delete doc.meta.workItem;
      },
      picked.dir,
    );
  });
}

/**
 * "Mark as Done" (S-21): from a session node, or from the chat panel's
 * title bar (no node: the active chat panel), else a picker. Persists
 * `status: done`; refused while the session is live (here: running; in
 * another window: always).
 */
async function markDone(ctx: FeatureContext, node?: unknown): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const activePanel = node instanceof SessionNode ? undefined : ctx.openSessions.all().find((o) => o.active());
  const entry = activePanel
    ? undefined
    : await sessionOf(ctx, node instanceof SessionNode ? node : undefined, 'Mark as Done');
  const sessionId = activePanel?.sessionId ?? entry?.id;
  if (!sessionId) return;
  await write(ctx, 'Mark as Done', async () => {
    const open = activePanel ?? ctx.openSessions.get(sessionId);
    if (open?.markDone) return open.markDone();
    const owner = ctx.statusBus.ownerOf(sessionId);
    if (owner && !owner.local) {
      throw new VaultWriteError(`the session is live in the window "${owner.folder}". Mark it as done there.`);
    }
    const file = open?.file ?? entry?.file;
    if (!file) throw new VaultWriteError('the session has not been saved yet.');
    await editClosedSession(file, deps(ctx), (doc) => {
      doc.meta.status = 'done';
    });
    if (open) void vscode.window.showInformationMessage('AgentDesk: marked as done.');
  });
}

/**
 * "Reveal Files Touched" (S-23): the session's `filesTouched` (catalog
 * front-matter) plus its snapshot index, in a QuickPick; the picked file
 * opens as a diff against its pre-edit snapshot, or plain without one.
 * Relative entries resolve against the session's folder (item worktree /
 * repo, Inbox: the first workspace folder).
 */
async function revealFilesTouched(ctx: FeatureContext, node?: AgentDeskNode): Promise<void> {
  const entry = await sessionOf(ctx, node, 'Reveal Files Touched');
  if (!entry) return;
  try {
    const store = snapshotStoreFor(ctx.extension, ctx.log);
    let cwd: string | undefined;
    if (entry.filesTouched.some((f) => !path.isAbsolute(f))) {
      const item = entry.itemId ? ctx.catalog.item(entry.itemId) : undefined;
      const placed = item ? await itemPlace(item, ctx.catalog.project(item.projectSlug)) : undefined;
      cwd = placed ? (placed.ok ? placed.place.cwd : undefined) : inboxCwd();
    }
    const touched = new TouchedFiles(entry.filesTouched, cwd);
    for (const e of await store.list(entry.id)) touched.add(e.path);
    const files = touched.list();
    if (!files.length) {
      void vscode.window.showInformationMessage(`AgentDesk: "${entry.title}" has not touched any files.`);
      return;
    }
    type Pick = vscode.QuickPickItem & { file: string | undefined };
    const picked = await vscode.window.showQuickPick<Pick>(
      files.map((f) => ({
        label: path.basename(f.label),
        description: f.label,
        ...(f.path ? {} : { detail: 'The folder of this session is not known; the file cannot be opened.' }),
        file: f.path,
      })),
      { title: `AgentDesk: Files Touched by "${entry.title}"`, matchOnDescription: true },
    );
    if (!picked?.file) return;
    await openTouchedFile(store, entry.id, picked.file, picked.description ?? picked.label);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.log.error(`Reveal Files Touched failed: ${message}`, err);
    void vscode.window.showErrorMessage(`AgentDesk: Reveal Files Touched failed. ${message}`);
  }
}

function deps(ctx: FeatureContext): PersistenceDeps {
  return { writeLock: ctx.writeLock, vaultLock: ctx.vaultLock, catalog: ctx.catalog, log: ctx.log };
}

async function write(ctx: FeatureContext, what: string, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (err instanceof VaultLockedError) return showLocked(ctx);
    const message =
      err instanceof VaultWriteError || err instanceof LockTimeoutError
        ? err.message
        : `${what} failed: ${err instanceof Error ? err.message : String(err)}`;
    ctx.log.error(`${what} failed: ${message}`, err);
    void vscode.window.showErrorMessage(`AgentDesk: ${message}`);
  }
}

function showLocked(ctx: FeatureContext): void {
  const s = ctx.writeLock.state;
  const reason = s.locked ? s.reason : 'unknown reason';
  void vscode.window.showErrorMessage(`AgentDesk: the vault is write-locked, nothing was written. ${reason}`);
}
