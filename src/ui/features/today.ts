// Today view (S-17): the "Today" root node (order 0) with Live, Recent and
// Stale groups from core/workflow/today, read from the catalog and the
// live status of all windows (ctx.statusBus). Only non-empty groups show.
//
// Updates: the Today node is refreshed on every live-status change (the bus
// fires synchronously for this window; other windows arrive through S-21's
// status publisher), on catalog changes, on `agentdesk.phases` changes, and
// hourly so the 3/7-day boundaries roll over.

import * as vscode from 'vscode';
import { itemLabel } from '../../core/vault/itemRepo';
import { buildToday } from '../../core/workflow/today';
import { ROOT_KIND, type AgentDeskNode } from '../tree/agentDeskTree';
import { MessageNode } from '../tree/nodes/messageNode';
import { OPEN_SESSION_COMMAND } from '../tree/nodes/sessionNode';
import {
  OPEN_TODAY_SESSION_COMMAND,
  TodayGroupNode,
  TodayItemNode,
  TodayRootNode,
  TodaySessionNode,
} from '../tree/nodes/todayNode';
import type { Feature, FeatureContext } from './index';
import { configuredPhases } from './items';

const ROLLOVER_MS = 60 * 60 * 1000;

export const todayFeature: Feature = {
  id: 'today',
  activate(ctx) {
    // One instance, so `tree.refresh(root)` re-reads exactly this node.
    const root = new TodayRootNode();
    const refresh = (): void => ctx.tree.refresh(root);
    const timer = setInterval(refresh, ROLLOVER_MS);
    const catalogListener = ctx.catalog.onDidChange(refresh);

    ctx.extension.subscriptions.push(
      ctx.tree.registerChildren(
        ROOT_KIND,
        async () => {
          await ctx.catalog.ready();
          return ctx.catalog.vaultExists ? [root] : [];
        },
        0,
      ),
      ctx.tree.registerChildren(TodayRootNode.kind, () => todayGroups(ctx)),
      ctx.tree.registerChildren(TodayGroupNode.kind, (parent) =>
        parent instanceof TodayGroupNode ? parent.children : [],
      ),
      ctx.liveStatus.onDidChange(refresh),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('agentdesk.phases')) refresh();
      }),
      vscode.commands.registerCommand(OPEN_TODAY_SESSION_COMMAND, (sessionId?: unknown) =>
        typeof sessionId === 'string' ? openLiveSession(ctx, sessionId) : undefined,
      ),
      { dispose: () => (clearInterval(timer), catalogListener.dispose()) },
    );
  },
};

async function todayGroups(ctx: FeatureContext): Promise<AgentDeskNode[]> {
  await ctx.catalog.ready();
  const c = ctx.catalog;
  const now = Date.now();
  const phases = configuredPhases();
  const labels = c.labels();
  const groups = buildToday({
    items: c.allItems(),
    sessions: c.allSessions(),
    live: ctx.statusBus.all(),
    phases,
    now,
  });
  const itemName = (id: string | undefined): string | undefined => {
    const i = id ? c.item(id) : undefined;
    return i ? itemLabel(i) : undefined;
  };
  const projectName = (slug: string): string => c.project(slug)?.name ?? slug;
  const out: AgentDeskNode[] = [];
  if (groups.live.length) {
    out.push(
      new TodayGroupNode(
        'live',
        groups.live.map((l) => new TodaySessionNode(l, itemName(l.itemId))),
      ),
    );
  }
  for (const kind of ['recent', 'stale'] as const) {
    const list = groups[kind];
    if (!list.length) continue;
    out.push(
      new TodayGroupNode(
        kind,
        list.map((e) => new TodayItemNode(kind, e, phases, labels, now, projectName(e.item.projectSlug))),
      ),
    );
  }
  return out.length ? out : [new MessageNode('Nothing running, nothing recent', 'info')];
}

/** Opens a live session by id: its panel here, else its file (remote ones read-only, S-21). */
async function openLiveSession(ctx: FeatureContext, sessionId: string): Promise<void> {
  const open = ctx.openSessions.get(sessionId);
  if (open) return open.reveal();
  await ctx.catalog.ready();
  const file = ctx.catalog.sessionById(sessionId)?.file;
  if (file) {
    await vscode.commands.executeCommand(OPEN_SESSION_COMMAND, file);
    return;
  }
  const owner = ctx.statusBus.ownerOf(sessionId);
  void vscode.window.showInformationMessage(
    owner && !owner.local
      ? `AgentDesk: this session has not been saved yet. It is open in the window "${owner.folder}".`
      : 'AgentDesk: this session has not been saved yet.',
  );
}
