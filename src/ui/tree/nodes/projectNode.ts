import * as vscode from 'vscode';
import type { ProjectEntry } from '../../../core/vault/vaultReader';
import type { AgentDeskNode } from '../agentDeskTree';

const CODICON_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** A project from `projects/<slug>/project.md`. Children (work items) come from S-06. */
export class ProjectNode implements AgentDeskNode {
  static readonly kind = 'project';
  readonly kind = ProjectNode.kind;

  constructor(readonly entry: ProjectEntry) {}

  toTreeItem(): vscode.TreeItem {
    const { entry } = this;
    const item = new vscode.TreeItem(entry.name);
    item.id = `project:${entry.slug}`;
    if (entry.warning) {
      item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
      item.tooltip = `${entry.file}\n${entry.warning}`;
      item.contextValue = 'project.invalid';
    } else {
      const icon = entry.project?.icon;
      item.iconPath = new vscode.ThemeIcon(icon && CODICON_ID.test(icon) ? icon : 'project');
      item.tooltip = entry.dir;
      item.contextValue = 'project';
    }
    return item;
  }
}
