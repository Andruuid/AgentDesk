// Handoff commands (S-26).
//
// - "Wrap Up" (`agentdesk.wrapUp`): from a session node (tree), the chat
//   panel's title bar / palette (the active chat panel, else a picker). The
//   work runs in the session's panel (chat/wrapUp.ts, through
//   OpenSession.wrapUp), so the panel's in-memory session keeps the new
//   `summary`; a closed session is opened first.
// - "Continue" (`agentdesk.continueItem`): from an item node, the detail
//   panel's Handoff section, the palette (active item, else a picker). With
//   a `handoff.md`, a new session in the item opens seeded with it: the
//   handoff is in its system context (chat/sessionContext.ts itemPlace), a
//   notice says so and the message box is pre-filled — nothing is sent
//   until the user presses Enter. Without one, the item's newest session
//   resumes (catalog `sessionsOfItem`); with no session either, a new one
//   starts.

import * as vscode from 'vscode';
import type { SessionEntry } from '../../core/vault/sessionRepo';
import { readHandoff } from '../../core/workflow/handoff';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { ItemNode } from '../tree/nodes/itemNode';
import { OPEN_SESSION_COMMAND, SessionNode } from '../tree/nodes/sessionNode';
import type { OpenSession } from '../chat/openSessions';
import { NEW_SESSION_COMMAND, type NewSessionRequest, pickSessionFile } from './chat';
import type { Feature, FeatureContext } from './index';
import { pickItem } from './items';

export const WRAP_UP_COMMAND = 'agentdesk.wrapUp';
export const CONTINUE_ITEM_COMMAND = 'agentdesk.continueItem';

export const handoffFeature: Feature = {
  id: 'handoff',
  activate(ctx) {
    ctx.extension.subscriptions.push(
      vscode.commands.registerCommand(WRAP_UP_COMMAND, (node?: unknown) => wrapUp(ctx, node)),
      vscode.commands.registerCommand(CONTINUE_ITEM_COMMAND, (arg?: AgentDeskNode | string) => continueItem(ctx, arg)),
    );
  },
};

async function wrapUp(ctx: FeatureContext, node?: unknown): Promise<void> {
  if (!ctx.writeLock.isWritable) {
    const s = ctx.writeLock.state;
    void vscode.window.showErrorMessage(
      `AgentDesk: the vault is write-locked, nothing was written. ${s.locked ? s.reason : ''}`.trim(),
    );
    return;
  }
  let open: OpenSession | undefined;
  if (node instanceof SessionNode) {
    open = await openedSession(ctx, node.entry.id, node.entry.file);
  } else {
    open = ctx.openSessions.all().find((o) => o.active());
    if (!open) {
      const file = await pickSessionFile(ctx, 'AgentDesk: Wrap Up');
      const entry = file ? ctx.catalog.sessionByFile(file) : undefined;
      if (!file) return;
      open = await openedSession(ctx, entry?.id, file);
    }
  }
  if (!open) return;
  open.reveal();
  if (!open.wrapUp) {
    void vscode.window.showErrorMessage(
      'AgentDesk: this session is read-only here (its file, provider or another window), so it cannot be wrapped up.',
    );
    return;
  }
  await open.wrapUp();
}

/** The open panel of a session, opening it first when it is closed. */
async function openedSession(
  ctx: FeatureContext,
  sessionId: string | undefined,
  file: string,
): Promise<OpenSession | undefined> {
  const existing = sessionId ? ctx.openSessions.get(sessionId) : undefined;
  if (existing) return existing;
  await vscode.commands.executeCommand(OPEN_SESSION_COMMAND, file);
  const entry = ctx.catalog.sessionByFile(file);
  return (entry && ctx.openSessions.get(entry.id)) ?? (sessionId ? ctx.openSessions.get(sessionId) : undefined);
}

async function continueItem(ctx: FeatureContext, arg?: AgentDeskNode | string): Promise<void> {
  await ctx.catalog.ready();
  const item =
    arg instanceof ItemNode
      ? ctx.catalog.item(arg.entry.id)
      : typeof arg === 'string'
        ? ctx.catalog.item(arg)
        : (ctx.activeItem.get() ?? (await pickItem(ctx, 'Continue')));
  if (!item) {
    if (arg) void vscode.window.showWarningMessage('AgentDesk: this work item is no longer in the vault.');
    return;
  }
  const handoff = await readHandoff(item.dir);
  if (handoff?.trim()) {
    const request: NewSessionRequest = { itemId: item.id, fromHandoff: true };
    await vscode.commands.executeCommand(NEW_SESSION_COMMAND, request);
    return;
  }
  // The one worked on last (`updated`); the catalog lists by `created`.
  const last = ctx.catalog
    .sessionsOfItem(item.id)
    .filter((s) => !s.archived && !s.warning)
    .reduce<SessionEntry | undefined>((best, s) => (!best || s.updated > best.updated ? s : best), undefined);
  if (last) {
    await vscode.commands.executeCommand(OPEN_SESSION_COMMAND, last.file);
    return;
  }
  const request: NewSessionRequest = { itemId: item.id };
  await vscode.commands.executeCommand(NEW_SESSION_COMMAND, request);
}
