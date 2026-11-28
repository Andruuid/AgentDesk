import * as vscode from 'vscode';
import { findPhase, type Phase } from '../../../core/model/phases';
import { itemLabel, type ItemEntry } from '../../../core/vault/itemRepo';
import { findLabel, labelColor } from '../../../core/vault/labelRepo';
import type { Label } from '../../../core/vault/vaultConfig';
import type { AgentDeskNode } from '../agentDeskTree';

/**
 * A work item under its project, from the catalog (S-06). Description is the
 * `[Phase]` badge; a phase that is not configured gets a warning icon.
 * Labels (S-08) follow the badge as `🏷 backend, api`; their colors (from
 * `agentdesk.json`, neutral when unknown) are named in the tooltip, since
 * tree descriptions cannot be colored. Children (sessions) come from S-19.
 */
export class ItemNode implements AgentDeskNode {
  static readonly kind = 'item';
  readonly kind = ItemNode.kind;

  constructor(
    readonly entry: ItemEntry,
    private readonly phases: readonly Phase[],
    private readonly labels: readonly Label[] = [],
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
    const names = entry.item?.labels ?? [];
    const badge = names.length ? ` 🏷 ${names.join(', ')}` : '';
    const labelLine = names.length
      ? `\nLabels: ${names.map((n) => `${n} (${labelDescription(this.labels, n)})`).join(', ')}`
      : '';
    const phase = findPhase(this.phases, entry.phase);
    if (phase) {
      item.description = `[${phase.name}]${badge}`;
      item.iconPath = new vscode.ThemeIcon(phase.icon ?? 'circle-large-outline');
      item.tooltip = `${itemLabel(entry)}\nPhase: ${phase.name}${labelLine}\n${entry.dir}`;
    } else {
      item.description = `[${entry.phase ?? 'no phase'}]${badge}`;
      item.iconPath = warningIcon();
      item.tooltip = entry.phase
        ? `${itemLabel(entry)}\nUnknown phase "${entry.phase}" (not in agentdesk.phases). Use Change Phase to fix.${labelLine}\n${entry.dir}`
        : `${itemLabel(entry)}\nNo phase set. Use Change Phase to set one.${labelLine}\n${entry.dir}`;
    }
    return item;
  }
}

/** Color of a label for the tooltip; unknown labels and colors are neutral. */
function labelDescription(labels: readonly Label[], name: string): string {
  if (!findLabel(labels, name)) return 'not in agentdesk.json, neutral';
  return labelColor(labels, name) ?? 'neutral';
}

function warningIcon(): vscode.ThemeIcon {
  return new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
}
