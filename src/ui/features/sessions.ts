// Sessions in the tree (S-19): saved sessions under each work item and the
// Inbox, newest first, from the catalog (front-matter only, performance
// rule 3), plus "Rename Session" and "Move to Work Item…". An open session
// is renamed / moved through its panel (ctx.openSessions), so the panel
// keeps saving to the new path; a closed one is edited on disk.

import * as vscode from 'vscode';
import { itemLabel } from '../../core/vault/itemRepo';
import { inboxSessionsDir, itemSessionsDir, type SessionEntry } from '../../core/vault/sessionRepo';
import { LockTimeoutError } from '../../core/vault/sharedLock';
import { VaultWriteError } from '../../core/vault/vaultWriter';
import { VaultLockedError } from '../../core/vault/writeLock';
import { editClosedSession, type PersistenceDeps } from '../chat/sessionPersistence';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { InboxNode } from '../tree/nodes/inboxNode';
import { ItemNode } from '../tree/nodes/itemNode';
import { SessionNode } from '../tree/nodes/sessionNode';
import { pickSessionFile } from './chat';
import type { Feature, FeatureContext } from './index';

export const RENAME_SESSION_COMMAND = 'agentdesk.renameSession';
export const MOVE_SESSION_COMMAND = 'agentdesk.moveSession';

export const sessionsFeature: Feature = {
  id: 'sessions',
  activate(ctx) {
    const nodes = (list: readonly SessionEntry[]): SessionNode[] =>
      list.filter((s) => !s.archived).map((s) => new SessionNode(s));
    ctx.extension.subscriptions.push(
      ctx.tree.registerChildren(ItemNode.kind, async (parent) => {
        if (!(parent instanceof ItemNode)) return [];
        await ctx.catalog.ready();
        return nodes(ctx.catalog.sessionsOfItem(parent.entry.id));
      }),
      ctx.tree.registerChildren(InboxNode.kind, async () => {
        await ctx.catalog.ready();
        return nodes(ctx.catalog.inboxSessions());
      }),
      vscode.commands.registerCommand(RENAME_SESSION_COMMAND, (node?: AgentDeskNode) => renameSession(ctx, node)),
      vscode.commands.registerCommand(MOVE_SESSION_COMMAND, (node?: AgentDeskNode) => moveSession(ctx, node)),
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
