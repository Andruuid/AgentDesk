// The AgentDesk tree view's data provider.
//
// Conflict rule (S-01): this file knows no concrete node type. Node types
// live in ./nodes/, and features register "child providers" keyed by the
// parent node's `kind` ('root' for the top level). A new slice adds nodes
// under an existing node by registering a provider for that kind, without
// editing the parent node or this file.
//
// Performance rule 2: getChildren(node) only calls the providers
// registered for that node's kind, so expanding a node reads only its
// own children.
//
// S-34: an optional node filter (`setFilter`, see treeFilter.ts) hides the
// children it rejects, at every level.
//
// Since the sidebar webview (ui/webviews/sidebarView.ts) replaced the native
// tree view, nothing renders this provider: it stays the registration hub
// features use, and its change event (`refresh`, `setFilter`, registrations)
// is what makes the sidebar re-post its snapshot. `filterInfo` carries the
// S-34 query and catalog match to the sidebar model.

import * as vscode from 'vscode';
import type { CatalogMatch } from '../../core/index/filterMatch';

export const ROOT_KIND = 'root';

/** A node in the AgentDesk tree. Implementations live in ./nodes/. */
export interface AgentDeskNode {
  /** Node type, e.g. 'project', 'inbox'. Child providers are keyed by it. */
  readonly kind: string;
  /**
   * Builds the tree item. Leave `collapsibleState` undefined to let the tree
   * decide: collapsed if any child provider is registered for this kind.
   */
  toTreeItem(): vscode.TreeItem;
}

/** Returns the children contributed to `parent` (undefined for the root). */
export type ChildProvider = (
  parent: AgentDeskNode | undefined,
) => readonly AgentDeskNode[] | Promise<readonly AgentDeskNode[]>;

/**
 * Adjusts the tree item of a node of one kind after `toTreeItem` (S-21:
 * live status on sessions and items), so a slice can decorate a node type
 * without editing it or its child provider.
 */
export type NodeDecorator = (node: AgentDeskNode, item: vscode.TreeItem) => void;

/**
 * Cheap, synchronous "does `parent` have children from this provider?".
 * Lets the tree leave out the expand arrow of an empty node (an item
 * without sessions). A provider without one is assumed to have children.
 */
export type HasChildren = (parent: AgentDeskNode) => boolean;

interface Registration {
  readonly order: number;
  readonly provider: ChildProvider;
  readonly hasChildren?: HasChildren;
}

export class AgentDeskTree implements vscode.TreeDataProvider<AgentDeskNode>, vscode.Disposable {
  private readonly providers = new Map<string, Registration[]>();
  private readonly decorators = new Map<string, NodeDecorator[]>();
  private readonly changed = new vscode.EventEmitter<AgentDeskNode | undefined>();
  private filter: ((node: AgentDeskNode) => boolean) | undefined;
  private info: { readonly query: string; readonly match: CatalogMatch } | undefined;
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly log: vscode.LogOutputChannel) {}

  /**
   * Contributes children under every node of `parentKind`. Lower `order`
   * comes first. Root order in use: Today 0, Inbox 10, projects 20, Archive 90.
   */
  registerChildren(
    parentKind: string,
    provider: ChildProvider,
    order = 50,
    hasChildren?: HasChildren,
  ): vscode.Disposable {
    const list = this.providers.get(parentKind) ?? [];
    const reg: Registration = { order, provider, ...(hasChildren ? { hasChildren } : {}) };
    list.push(reg);
    list.sort((a, b) => a.order - b.order);
    this.providers.set(parentKind, list);
    this.changed.fire(undefined);
    return new vscode.Disposable(() => {
      const current = this.providers.get(parentKind);
      if (!current) return;
      const i = current.indexOf(reg);
      if (i >= 0) current.splice(i, 1);
      this.changed.fire(undefined);
    });
  }

  /** Decorates every node of `kind` (S-21). Call `refresh()` when the decoration's inputs change. */
  registerDecorator(kind: string, decorator: NodeDecorator): vscode.Disposable {
    const list = this.decorators.get(kind) ?? [];
    list.push(decorator);
    this.decorators.set(kind, list);
    this.changed.fire(undefined);
    return new vscode.Disposable(() => {
      const i = list.indexOf(decorator);
      if (i >= 0) list.splice(i, 1);
      this.changed.fire(undefined);
    });
  }

  /** S-34: shows only the nodes `filter` accepts (undefined: all); refreshes the tree. */
  setFilter(
    filter: ((node: AgentDeskNode) => boolean) | undefined,
    info?: { readonly query: string; readonly match: CatalogMatch },
  ): void {
    this.filter = filter;
    this.info = filter ? info : undefined;
    this.changed.fire(undefined);
  }

  /** The S-34 query and match behind the current filter (for the sidebar). */
  get filterInfo(): { readonly query: string; readonly match: CatalogMatch } | undefined {
    return this.info;
  }

  get filtered(): boolean {
    return this.filter !== undefined;
  }

  /** Re-reads `node`'s children, or the whole tree when omitted. */
  refresh(node?: AgentDeskNode): void {
    this.changed.fire(node);
  }

  getTreeItem(node: AgentDeskNode): vscode.TreeItem {
    const item = node.toTreeItem();
    for (const decorate of this.decorators.get(node.kind) ?? []) {
      try {
        decorate(node, item);
      } catch (err) {
        this.log.error(`Tree: decorating a ${node.kind} node failed`, err);
      }
    }
    // `new vscode.TreeItem(label)` defaults collapsibleState to None, not
    // undefined, so "unset" and None look the same here: a node gets an
    // expand arrow when a registered child provider may have children for
    // it (no `hasChildren`, or it says yes), unless it chose Expanded itself.
    if (this.mayHaveChildren(node)) {
      if (!item.collapsibleState) item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
    } else {
      item.collapsibleState = vscode.TreeItemCollapsibleState.None;
    }
    return item;
  }

  private mayHaveChildren(node: AgentDeskNode): boolean {
    return (this.providers.get(node.kind) ?? []).some((r) => {
      if (!r.hasChildren) return true;
      try {
        return r.hasChildren(node);
      } catch (err) {
        this.log.error(`Tree: checking the children of a ${node.kind} node failed`, err);
        return true;
      }
    });
  }

  async getChildren(node?: AgentDeskNode): Promise<AgentDeskNode[]> {
    const list = this.providers.get(node ? node.kind : ROOT_KIND) ?? [];
    const results = await Promise.all(
      list.map(async ({ provider }) => {
        try {
          return await provider(node);
        } catch (err) {
          this.log.error(`Tree: loading children of ${node?.kind ?? ROOT_KIND} failed`, err);
          return [];
        }
      }),
    );
    const children = results.flat();
    const filter = this.filter;
    if (!filter) return children;
    return children.filter((child) => {
      try {
        return filter(child);
      } catch (err) {
        this.log.error(`Tree: filtering a ${child.kind} node failed`, err);
        return true;
      }
    });
  }

  dispose(): void {
    this.changed.dispose();
    this.providers.clear();
    this.decorators.clear();
  }
}
