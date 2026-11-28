// Tree filter (S-34): which tree nodes stay visible for a filter query.
// The match itself is computed from the catalog (core/index/filterMatch.ts,
// plus index hits for full-text); this module maps it onto the node types.
// AgentDeskTree consults the predicate in getChildren, so every level is
// filtered without its child providers knowing.

import type { CatalogMatch } from '../../core/index/filterMatch';
import { pathKey, type SessionEntry } from '../../core/vault/sessionRepo';
import type { AgentDeskNode } from './agentDeskTree';
import { ArchivedItemNode, ArchivedSessionNode, ArchiveGroupNode, ArchiveRootNode } from './nodes/archiveNode';
import { InboxNode } from './nodes/inboxNode';
import { ItemNode } from './nodes/itemNode';
import { ProjectNode } from './nodes/projectNode';
import { SessionNode } from './nodes/sessionNode';
import { TodayRootNode } from './nodes/todayNode';

export type TreeNodeFilter = (node: AgentDeskNode) => boolean;

/** Matching items with their path (project → item → sessions); Today is hidden; unknown node kinds stay. */
export function treeFilterPredicate(m: CatalogMatch): TreeNodeFilter {
  const session = (s: SessionEntry): boolean =>
    (s.itemId !== undefined && m.wholeItems.has(s.itemId)) || m.sessions.has(pathKey(s.file));
  return (node) => {
    if (node instanceof ProjectNode) return m.projects.has(node.entry.slug);
    if (node instanceof ItemNode) return m.items.has(node.entry.id);
    if (node instanceof SessionNode) return session(node.entry);
    if (node instanceof InboxNode) return m.inbox;
    if (node instanceof TodayRootNode) return false;
    if (node instanceof ArchiveRootNode) return m.archivedProjects.size > 0 || m.archivedInbox;
    if (node instanceof ArchiveGroupNode)
      return node.slug === undefined ? m.archivedInbox : m.archivedProjects.has(node.slug);
    if (node instanceof ArchivedItemNode) return m.items.has(node.entry.id);
    if (node instanceof ArchivedSessionNode) return session(node.entry);
    return true;
  };
}

/** Nothing matched (the tree shows only messages). */
export function isEmptyMatch(m: CatalogMatch): boolean {
  return !m.items.size && !m.sessions.size;
}
