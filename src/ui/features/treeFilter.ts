// Tree filter feature (S-34): "Filter Tree…" asks for a query in the search
// syntax (core/index/queryParser.ts: `SHOP-482`, `label:backend rounding`,
// `in:archive` …) and the tree then shows only the matching work items and
// sessions with their path (project → item → sessions); Today is hidden.
// Keys, labels, phases, projects and titles match against the catalog (no
// index needed); with free text the index adds full-text hits (transcripts,
// notes, context files) when it is available. "Clear Filter" (title bar,
// context key `agentdesk.treeFiltered`) shows everything again. The match is
// recomputed when the catalog changes. The view message names the filter.

import * as vscode from 'vscode';
import { matchCatalog, type CatalogMatch } from '../../core/index/filterMatch';
import { parseQuery } from '../../core/index/queryParser';
import type { SearchHit } from '../../core/index/searchQuery';
import { pathKey } from '../../core/vault/sessionRepo';
import { ArchiveGroupNode, ArchiveRootNode, ArchivedItemNode } from '../tree/nodes/archiveNode';
import { InboxNode } from '../tree/nodes/inboxNode';
import { ItemNode } from '../tree/nodes/itemNode';
import { ProjectNode } from '../tree/nodes/projectNode';
import { isEmptyMatch, treeFilterPredicate } from '../tree/treeFilter';
import type { Feature } from './index';

export const FILTER_TREE_COMMAND = 'agentdesk.filterTree';
export const CLEAR_TREE_FILTER_COMMAND = 'agentdesk.clearTreeFilter';
const CONTEXT_KEY = 'agentdesk.treeFiltered';
const RECOMPUTE_MS = 300;
const INDEX_HITS_PER_TYPE = 100;

export const treeFilterFeature: Feature = {
  id: 'treeFilter',
  activate(ctx) {
    let query: string | undefined;
    let match: CatalogMatch | undefined;
    let seq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const apply = async (): Promise<void> => {
      const mine = ++seq;
      if (!query) {
        match = undefined;
        ctx.tree.setFilter(undefined);
        ctx.treeView.message = undefined;
        void vscode.commands.executeCommand('setContext', CONTEXT_KEY, false);
        return;
      }
      const q = query;
      await ctx.catalog.ready();
      const parsed = parseQuery(q);
      let hits: readonly SearchHit[] = [];
      if (parsed.text.trim() && ctx.search.available) {
        hits = (await ctx.search.search(q, INDEX_HITS_PER_TYPE)).hits;
      }
      if (mine !== seq) return;
      match = matchCatalog(ctx.catalog, parsed, hits);
      ctx.tree.setFilter(treeFilterPredicate(match));
      ctx.treeView.message = isEmptyMatch(match) ? `Filter "${q}": nothing matches.` : `Filter: ${q}`;
      void vscode.commands.executeCommand('setContext', CONTEXT_KEY, true);
    };
    const run = (): void => void apply().catch((err: unknown) => ctx.log.error('Tree filter failed', err));

    // Matching containers open by default while filtered (VS Code keeps a node's own expansion state once set).
    const expand = (show: (node: unknown) => boolean) => (node: unknown, item: vscode.TreeItem) => {
      if (match && show(node)) item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    };
    const hasVisibleSessions = (node: unknown): boolean => {
      const m = match;
      if (!m || !(node instanceof ItemNode || node instanceof ArchivedItemNode)) return false;
      if (m.wholeItems.has(node.entry.id)) return ctx.catalog.sessionsOfItem(node.entry.id).length > 0;
      return ctx.catalog.sessionsOfItem(node.entry.id).some((s) => m.sessions.has(pathKey(s.file)));
    };

    const catalogListener = ctx.catalog.onDidChange(() => {
      if (!query) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(run, RECOMPUTE_MS);
    });

    ctx.extension.subscriptions.push(
      { dispose: () => (catalogListener.dispose(), timer && clearTimeout(timer)) },
      ...[ProjectNode.kind, InboxNode.kind, ArchiveRootNode.kind, ArchiveGroupNode.kind].map((kind) =>
        ctx.tree.registerDecorator(
          kind,
          expand(() => true),
        ),
      ),
      ctx.tree.registerDecorator(ItemNode.kind, expand(hasVisibleSessions)),
      ctx.tree.registerDecorator(ArchivedItemNode.kind, expand(hasVisibleSessions)),
      vscode.commands.registerCommand(FILTER_TREE_COMMAND, async (arg?: unknown) => {
        const value =
          typeof arg === 'string'
            ? arg
            : await vscode.window.showInputBox({
                title: 'AgentDesk: Filter Tree',
                value: query ?? '',
                prompt:
                  'Text and filters: project: label: phase:"In Review" provider: in:archive before:/after:YYYY-MM-DD SHOP-482',
                placeHolder: 'e.g. SHOP-482, or label:backend rounding',
              });
        if (value === undefined) return; // cancelled
        query = value.trim() || undefined;
        run();
      }),
      vscode.commands.registerCommand(CLEAR_TREE_FILTER_COMMAND, () => {
        query = undefined;
        run();
      }),
    );
    void vscode.commands.executeCommand('setContext', CONTEXT_KEY, false);
  },
};
