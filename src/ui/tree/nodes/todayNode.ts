import * as vscode from 'vscode';
import type { Phase } from '../../../core/model/phases';
import { timeAgo, type TodayItem, type TodayLive } from '../../../core/workflow/today';
import type { Label } from '../../../core/vault/vaultConfig';
import type { AgentDeskNode } from '../agentDeskTree';
import { ItemNode } from './itemNode';
import { applyLiveStatus, SessionNode } from './sessionNode';

// The "Today" root node (S-17, root order 0) and its groups: Live, Recent,
// Stale (core/workflow/today). Entries reuse the item and session tree items
// with their own ids and context values (they are leaves here: a click opens
// the item panel or the session, no context menu of the normal tree).

/** Command a click on a Today session runs (registered by the today feature): arg = session id. */
export const OPEN_TODAY_SESSION_COMMAND = 'agentdesk.today.openSession';
/** Command a click on a Today item runs (S-12 item panel): arg = item id. */
const OPEN_ITEM_COMMAND = 'agentdesk.openItem';

export class TodayRootNode implements AgentDeskNode {
  static readonly kind = 'today';
  readonly kind = TodayRootNode.kind;

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem('Today', vscode.TreeItemCollapsibleState.Expanded);
    item.id = 'today';
    item.iconPath = new vscode.ThemeIcon('calendar');
    item.contextValue = 'today';
    return item;
  }
}

export type TodayGroupKind = 'live' | 'recent' | 'stale';

const GROUPS: Record<TodayGroupKind, { label: string; icon: string; tooltip: string }> = {
  live: { label: 'Live', icon: 'pulse', tooltip: 'Sessions running or waiting for input, in all windows' },
  recent: { label: 'Recent', icon: 'history', tooltip: 'Work items with activity in the last 3 days' },
  stale: {
    label: 'Stale',
    icon: 'watch',
    tooltip: 'Work items in Implementing or Validating with no activity for 7 days or more',
  },
};

/** One group under Today; holds its entries (computed once per Today refresh). */
export class TodayGroupNode implements AgentDeskNode {
  static readonly kind = 'todayGroup';
  readonly kind = TodayGroupNode.kind;

  constructor(
    readonly group: TodayGroupKind,
    readonly children: readonly AgentDeskNode[],
  ) {}

  toTreeItem(): vscode.TreeItem {
    const g = GROUPS[this.group];
    const item = new vscode.TreeItem(g.label, vscode.TreeItemCollapsibleState.Expanded);
    item.id = `today:group:${this.group}`;
    item.iconPath = new vscode.ThemeIcon(g.icon);
    item.description = String(this.children.length);
    item.tooltip = g.tooltip;
    item.contextValue = 'today.group';
    return item;
  }
}

/** A live session (any window) under Today › Live. */
export class TodaySessionNode implements AgentDeskNode {
  static readonly kind = 'todaySession';
  readonly kind = TodaySessionNode.kind;

  constructor(
    readonly live: TodayLive,
    /** Label of its work item, when known. */
    private readonly itemLabel?: string,
  ) {}

  toTreeItem(): vscode.TreeItem {
    const { entry, session } = this.live;
    const item = session
      ? new SessionNode(session).toTreeItem()
      : new vscode.TreeItem(entry.title ?? 'New session', vscode.TreeItemCollapsibleState.None);
    if (!session) item.tooltip = `${entry.title ?? 'New session'}\nNot saved yet.`;
    if (entry.title) item.label = entry.title;
    applyLiveStatus(item, entry.status, entry.local ? undefined : entry.folder);
    if (this.itemLabel) {
      item.description = `${typeof item.description === 'string' ? item.description : ''} · ${this.itemLabel}`;
    }
    item.id = `today:session:${entry.sessionId}`;
    item.contextValue = 'today.session';
    item.command = { command: OPEN_TODAY_SESSION_COMMAND, title: 'Open Session', arguments: [entry.sessionId] };
    return item;
  }
}

/** A work item under Today › Recent or Stale. */
export class TodayItemNode implements AgentDeskNode {
  static readonly kind = 'todayItem';
  readonly kind = TodayItemNode.kind;

  constructor(
    readonly group: 'recent' | 'stale',
    readonly entry: TodayItem,
    private readonly phases: readonly Phase[],
    private readonly labels: readonly Label[],
    private readonly now: number,
    /** Project name, shown in the description. */
    private readonly projectName?: string,
  ) {}

  /** Lets "New Session" (a `{ itemId }` request) work from the Today row. */
  get itemId(): string {
    return this.entry.item.id;
  }

  toTreeItem(): vscode.TreeItem {
    const item = new ItemNode(this.entry.item, this.phases, this.labels).toTreeItem();
    item.collapsibleState = vscode.TreeItemCollapsibleState.None;
    item.id = `today:${this.group}:${this.entry.item.id}`;
    const when = timeAgo(this.entry.lastActivity, this.now);
    item.description = [this.projectName, typeof item.description === 'string' ? item.description : '', when]
      .filter(Boolean)
      .join(' · ');
    const line = `Last activity: ${new Date(this.entry.lastActivity).toLocaleString()} (${when})`;
    item.tooltip = typeof item.tooltip === 'string' ? `${item.tooltip}\n${line}` : line;
    item.contextValue = 'today.item';
    item.command = { command: OPEN_ITEM_COMMAND, title: 'Open Work Item', arguments: [this.entry.item.id] };
    return item;
  }
}
