import * as vscode from 'vscode';
import { projectIcon, themeColorId } from '../../../core/model/projectColors';
import type { ProjectEntry } from '../../../core/vault/vaultReader';
import type { AgentDeskNode } from '../agentDeskTree';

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
      // S-07: codicon tinted in the project color; an emoji icon is a label prefix.
      const { codicon, prefix } = projectIcon(entry.project?.icon);
      const color = themeColorId(entry.project?.color);
      item.iconPath = new vscode.ThemeIcon(codicon, color ? new vscode.ThemeColor(color) : undefined);
      if (prefix) item.label = `${prefix} ${entry.name}`;
      item.tooltip = entry.dir;
      item.contextValue = 'project';
    }
    return item;
  }
}
