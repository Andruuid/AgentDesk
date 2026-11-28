import * as vscode from 'vscode';
import type { Phase } from '../../../core/model/phases';
import { projectIcon, themeColorId } from '../../../core/model/projectColors';
import type { ItemEntry } from '../../../core/vault/itemRepo';
import type { SessionEntry } from '../../../core/vault/sessionRepo';
import type { Label } from '../../../core/vault/vaultConfig';
import type { ProjectEntry } from '../../../core/vault/vaultReader';
import type { AgentDeskNode } from '../agentDeskTree';
import { ItemNode } from './itemNode';
import { SessionNode } from './sessionNode';

// The "Archive" root node (S-15, root order 90) and what is under it, all
// from the catalog: one group per project that has archived content (the
// project itself archived, or some of its items or sessions), plus an Inbox
// group. Groups hold archived items and the archived sessions of live items;
// an archived item holds its sessions. Context values `archive.project`,
// `archive.item`, `archive.session` carry the Restore command.

/** The "Archive" root node. */
export class ArchiveRootNode implements AgentDeskNode {
  static readonly kind = 'archive';
  readonly kind = ArchiveRootNode.kind;

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem('Archive');
    item.id = 'archive';
    item.iconPath = new vscode.ThemeIcon('archive');
    item.contextValue = 'archive';
    return item;
  }
}

/** A project (archived as a whole, or live with archived items/sessions) or the Inbox, under Archive. */
export class ArchiveGroupNode implements AgentDeskNode {
  static readonly kind = 'archiveGroup';
  readonly kind = ArchiveGroupNode.kind;

  constructor(
    /** Project slug; undefined for the Inbox group. */
    readonly slug: string | undefined,
    /** Set when the project itself is archived (then it can be restored). */
    readonly archivedProject: ProjectEntry | undefined,
    readonly liveProject: ProjectEntry | undefined,
  ) {}

  get label(): string {
    if (this.slug === undefined) return 'Inbox';
    return this.archivedProject?.name ?? this.liveProject?.name ?? this.slug;
  }

  toTreeItem(): vscode.TreeItem {
    const item = new vscode.TreeItem(this.label);
    if (this.slug === undefined) {
      item.id = 'archive:inbox';
      item.iconPath = new vscode.ThemeIcon('inbox');
      item.contextValue = 'archive.group';
      return item;
    }
    item.id = `archive:project:${this.slug}`;
    const entry = this.archivedProject ?? this.liveProject;
    const { codicon, prefix } = projectIcon(entry?.project?.icon);
    const color = themeColorId(entry?.project?.color);
    item.iconPath = new vscode.ThemeIcon(codicon, color ? new vscode.ThemeColor(color) : undefined);
    if (prefix) item.label = `${prefix} ${this.label}`;
    if (this.archivedProject) {
      item.description = 'archived project';
      item.tooltip = `${this.archivedProject.dir}\nRestore brings the project back with everything archived along with it.`;
      item.contextValue = 'archive.project';
    } else {
      item.description = this.liveProject ? undefined : 'project no longer exists';
      item.tooltip = 'Archived work items and sessions of this project';
      item.contextValue = 'archive.group';
    }
    return item;
  }
}

/** An archived work item; its sessions are its children. */
export class ArchivedItemNode implements AgentDeskNode {
  static readonly kind = 'archivedItem';
  readonly kind = ArchivedItemNode.kind;

  constructor(
    readonly entry: ItemEntry,
    private readonly phases: readonly Phase[],
    private readonly labels: readonly Label[] = [],
  ) {}

  toTreeItem(): vscode.TreeItem {
    const item = new ItemNode(this.entry, this.phases, this.labels).toTreeItem();
    item.id = `archive:item:${this.entry.id}`;
    item.description = `${typeof item.description === 'string' ? `${item.description} · ` : ''}archived`;
    item.contextValue = 'archive.item';
    return item;
  }
}

/** An archived session; `itemLabel` names its live work item when shown under a project group. */
export class ArchivedSessionNode implements AgentDeskNode {
  static readonly kind = 'archivedSession';
  readonly kind = ArchivedSessionNode.kind;

  constructor(
    readonly entry: SessionEntry,
    private readonly itemLabel?: string,
  ) {}

  toTreeItem(): vscode.TreeItem {
    const item = new SessionNode(this.entry).toTreeItem();
    item.id = `archive:session:${this.entry.file.toLowerCase()}`;
    const date = typeof item.description === 'string' ? item.description : '';
    item.description = [this.itemLabel, date].filter(Boolean).join(' · ');
    item.contextValue = 'archive.session';
    return item;
  }
}
