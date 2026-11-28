import * as vscode from 'vscode';
import { EXTERNAL_DESCRIPTION } from '../../../core/session/externalAgent';
import { billingLabel, sessionBilling, sessionKind } from '../../../core/session/sessionFile';
import type { SessionEntry } from '../../../core/vault/sessionRepo';
import type { AgentDeskNode } from '../agentDeskTree';

/** Command a click on a session runs; registered by the chat feature. */
export const OPEN_SESSION_COMMAND = 'agentdesk.openSession';
/** S-42: what a click on an external stub session runs; registered by the externalAgent feature. */
export const OPEN_EXTERNAL_SESSION_COMMAND = 'agentdesk.openExternalSession';

/**
 * A saved session under its work item or the Inbox, from the catalog
 * (front-matter only, S-19). Clicking opens it. S-21: persisted `error` /
 * `done` here, live status through `applyLiveStatus` (a tree decorator).
 * S-37: the billing route is in the tooltip ("Billed: Copilot plan"); the
 * description adds "Anthropic" for Claude Code sessions, the ones billed
 * outside the Copilot plan.
 * S-42: an external stub (`kind: external`, VS Code's Claude agent) has its
 * own icon and says where its transcript lives; a click shows that instead
 * of a chat panel.
 */
export class SessionNode implements AgentDeskNode {
  static readonly kind = 'session';
  readonly kind = SessionNode.kind;

  constructor(readonly entry: SessionEntry) {}

  toTreeItem(): vscode.TreeItem {
    const { entry } = this;
    const item = new vscode.TreeItem(entry.title, vscode.TreeItemCollapsibleState.None);
    item.id = `session:${entry.file.toLowerCase()}`;
    item.command = { command: OPEN_SESSION_COMMAND, title: 'Open Session', arguments: [entry.file] };
    if (entry.warning) {
      item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
      item.tooltip = `${entry.file}\n${entry.warning}`;
      item.contextValue = 'session.invalid';
      return item;
    }
    const date = formatDate(entry.created);
    const billing = sessionBilling(entry);
    if (sessionKind(entry) === 'external') {
      item.command = {
        command: OPEN_EXTERNAL_SESSION_COMMAND,
        title: 'Show External Session',
        arguments: [entry.file],
      };
      item.description = `${EXTERNAL_DESCRIPTION} · ${date}`;
      item.iconPath = new vscode.ThemeIcon('link-external');
      item.tooltip = [
        entry.title,
        entry.externalNote ?? EXTERNAL_DESCRIPTION,
        ...(billing ? [billingLabel(billing)] : []),
        entry.file,
      ].join('\n');
      item.contextValue = 'session';
      return item;
    }
    const billed = billing?.route === 'anthropic' ? ' · Anthropic' : '';
    // Persisted status (S-21): error and done; live status is added by applyLiveStatus.
    if (entry.status === 'error') {
      item.description = `error · ${date}${billed}`;
      item.iconPath = new vscode.ThemeIcon('comment-unresolved', new vscode.ThemeColor('problemsErrorIcon.foreground'));
    } else if (entry.status === 'done') {
      item.description = `done · ${date}${billed}`;
      item.iconPath = new vscode.ThemeIcon('pass');
    } else {
      item.description = `${date}${billed}`;
      item.iconPath = new vscode.ThemeIcon('comment-discussion');
    }
    item.tooltip = [
      entry.title,
      `${entry.provider ?? 'unknown provider'}${entry.model ? ` · ${entry.model}` : ''}`,
      ...(billing ? [billingLabel(billing)] : []),
      entry.file,
    ]
      .concat(entry.summary ? [entry.summary] : [])
      .join('\n');
    item.contextValue = 'session';
    return item;
  }
}

/** Shows a live status (S-21) on a session's tree item; `owner` names another window. */
export function applyLiveStatus(item: vscode.TreeItem, status: 'running' | 'needs-input', owner?: string): void {
  const where = owner ? ` (in ${owner})` : '';
  const date = typeof item.description === 'string' ? item.description.replace(/^(error|done) · /, '') : '';
  if (status === 'running') {
    item.description = `● running${where}${date ? ` · ${date}` : ''}`;
    item.iconPath = new vscode.ThemeIcon('loading~spin');
  } else {
    item.description = `? needs input${where}${date ? ` · ${date}` : ''}`;
    item.iconPath = new vscode.ThemeIcon('question', new vscode.ThemeColor('notificationsWarningIcon.foreground'));
  }
  if (item.contextValue === 'session') item.contextValue = 'session.live';
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
