// Live session status across windows (S-21, "Several windows, one vault"
// rules 1 and 2). Starts the StatusPublisher on `<globalStorage>/runtime/
// status/` (heartbeat 10 s, poll 1.5 s, stale after 30 s), provides the merged
// status bus to `ctx.liveStatus` (board, Today), and shows it in the tree:
// sessions get `● running` / `? needs input` (naming the other window when
// it is not this one), items a running dot, and the view badge counts the
// sessions that need input in all windows.

import * as path from 'node:path';
import { StatusPublisher } from '../../core/session/statusPublisher';
import type { LiveEntry } from '../../core/session/statusBus';
import { ItemNode } from '../tree/nodes/itemNode';
import { applyLiveStatus, SessionNode } from '../tree/nodes/sessionNode';
import type { Feature, FeatureContext } from './index';

export const sessionStatusFeature: Feature = {
  id: 'sessionStatus',
  activate(ctx) {
    const bus = ctx.statusBus;
    const publisher = new StatusPublisher({
      dir: path.join(ctx.extension.globalStorageUri.fsPath, 'runtime', 'status'),
      bus,
      onError: (message, err) => ctx.log.warn(`${message}: ${err instanceof Error ? err.message : String(err)}`),
    });
    publisher.start();
    const updateBadge = (): void => {
      const n = bus.all().filter((e) => e.status === 'needs-input').length;
      ctx.treeView.badge = n
        ? { value: n, tooltip: n === 1 ? '1 session needs input' : `${n} sessions need input` }
        : undefined;
    };
    updateBadge();
    ctx.extension.subscriptions.push(
      ctx.liveStatus.provide(bus),
      bus.onDidChange(() => {
        updateBadge();
        ctx.tree.refresh();
      }),
      ctx.tree.registerDecorator(SessionNode.kind, (node, item) => {
        if (!(node instanceof SessionNode) || node.entry.warning) return;
        const live = bus.entry(node.entry.id);
        if (live) applyLiveStatus(item, live.status, live.local ? undefined : live.folder);
      }),
      ctx.tree.registerDecorator(ItemNode.kind, (node, item) => {
        if (!(node instanceof ItemNode)) return;
        const status = itemLiveStatus(ctx, node.entry.id);
        if (!status) return;
        const dot = status === 'needs-input' ? '? ' : '● ';
        item.description = `${dot}${typeof item.description === 'string' ? item.description : ''}`;
        const line = status === 'needs-input' ? 'A session needs input.' : 'A session is running.';
        item.tooltip = typeof item.tooltip === 'string' ? `${item.tooltip}\n${line}` : line;
      }),
      { dispose: () => void publisher.dispose() },
    );
  },
};

/** needs-input wins over running; from the live entries' work item and the catalog's sessions. */
function itemLiveStatus(ctx: FeatureContext, itemId: string): LiveEntry['status'] | undefined {
  const all = ctx.statusBus.all();
  if (!all.length) return undefined;
  const ids = new Set(ctx.catalog.sessionsOfItem(itemId).map((s) => s.id));
  const mine = all.filter((e) => e.workItem === itemId || ids.has(e.sessionId));
  if (mine.some((e) => e.status === 'needs-input')) return 'needs-input';
  return mine.length ? 'running' : undefined;
}
