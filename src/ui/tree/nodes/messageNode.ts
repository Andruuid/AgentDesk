import * as vscode from 'vscode';
import type { AgentDeskNode } from '../agentDeskTree';

/** A non-interactive line of text in the tree, e.g. "No vault at …". */
export class MessageNode implements AgentDeskNode {
  static readonly kind = 'message';
  readonly kind = MessageNode.kind;

  constructor(
    readonly label: string,
    readonly icon = 'info',
    readonly tooltip?: string,
  ) {}

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem(this.label, vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon(this.icon);
    item.tooltip = this.tooltip;
    item.contextValue = 'message';
    return item;
  }
}
