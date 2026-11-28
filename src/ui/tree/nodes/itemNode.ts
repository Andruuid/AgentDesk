import * as vscode from 'vscode';
import { findPhase, type Phase } from '../../../core/model/phases';
import { itemLabel, type ItemEntry } from '../../../core/vault/itemRepo';
import type { AgentDeskNode } from '../agentDeskTree';

/**
 * A work item under its project, from the catalog (S-06). Description is the
 * `[Phase]` badge; a phase that is not configured gets a warning icon.
 * Children (sessions) come from S-19.
 */
export class ItemNode implements AgentDeskNode {
  static readonly kind = 'item';
  readonly kind = ItemNode.kind;

  constructor(
    readonly entry: ItemEntry,
    private readonly phases: readonly Phase[],
  ) {}

  toTreeItem(): vscode.TreeItem {
    const { entry } = this;
    const item = new vscode.TreeItem(itemLabel(entry));
    item.id = `item:${entry.id}`;
    item.contextValue = 'item';
    if (entry.warning) {
      item.iconPath = warningIcon();
      item.tooltip = `${entry.file}\n${entry.warning}`;
      item.contextValue = 'item.invalid';
      return item;
    }
    const phase = findPhase(this.phases, entry.phase);
    if (phase) {
      item.description = `[${phase.name}]`;
      item.iconPath = new vscode.ThemeIcon(phase.icon ?? 'circle-large-outline');
      item.tooltip = `${itemLabel(entry)}\nPhase: ${phase.name}\n${entry.dir}`;
    } else {
      item.description = `[${entry.phase ?? 'no phase'}]`;
      item.iconPath = warningIcon();
      item.tooltip = entry.phase
        ? `${itemLabel(entry)}\nUnknown phase "${entry.phase}" (not in agentdesk.phases). Use Change Phase to fix.\n${entry.dir}`
        : `${itemLabel(entry)}\nNo phase set. Use Change Phase to set one.\n${entry.dir}`;
    }
    return item;
  }
}

function warningIcon(): vscode.ThemeIcon {
  return new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
}
