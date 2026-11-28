import * as vscode from 'vscode';
import type { AgentDeskNode } from '../agentDeskTree';

/** Sessions without a work item. Empty until sessions register children for 'inbox' (S-19). */
export class InboxNode implements AgentDeskNode {
  static readonly kind = 'inbox';
  readonly kind = InboxNode.kind;

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem('Inbox');
    item.id = 'inbox';
    item.iconPath = new vscode.ThemeIcon('inbox');
    item.contextValue = 'inbox';
    return item;
  }
}
