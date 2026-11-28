// `AgentDesk: Search` QuickPick (S-31, build prompt section 6). Live results
// from the on-disk FTS5 index (core/index/searchIndex.ts) as you type,
// debounced; the query runs in the index worker, so the extension host stays
// responsive. While this window builds the index the title shows
// "Indexing… n of m" and results are re-queried as rows arrive (partial
// results). Picking a result opens the session (`agentdesk.openSession`
// with the file path; S-34 adds scroll-to-turn). The QuickPick's own
// filtering is off (`alwaysShow`): the index decides what matches.
// S-32: results are grouped by type (Work Items, Sessions, Context Files)
// with separators; full-text and fuzzy name hits arrive merged from the
// worker. An item opens its item panel (`agentdesk.openItem`), a context
// file opens in an editor.
// S-34: filter syntax (core/index/queryParser.ts; parsed again in the
// worker, so the main thread only shows it): the active filters are shown
// in the title. A session hit opens scrolled to its best-matching turn
// (`agentdesk.openSession(file, { turn })`).

import * as vscode from 'vscode';
import type { HitType, SearchHit } from '../../core/index/searchQuery';
import { describeFilters, hasFilters, parseQuery } from '../../core/index/queryParser';
import type { IndexProgress, SearchIndex } from '../../core/index/searchIndex';
import type { FeatureContext } from '../features/index';
import { OPEN_SESSION_COMMAND } from '../tree/nodes/sessionNode';

export const SEARCH_COMMAND = 'agentdesk.search';
const OPEN_ITEM_COMMAND = 'agentdesk.openItem';
const DEBOUNCE_MS = 120;
const REQUERY_WHILE_INDEXING_MS = 1_000;
const TITLE = 'AgentDesk: Search';

type Pick = vscode.QuickPickItem & { hit?: SearchHit };

const KIND_LABEL: Record<string, string> = {
  title: 'title',
  user: 'you',
  assistant: 'assistant',
  tool: 'tool',
  shell: 'shell',
  fileEdit: 'edit',
  permission: 'permission',
  notice: 'notice',
  unknown: 'turn',
  meta: 'labels',
  notes: 'notes',
  context: 'text',
};

const GROUPS: readonly { type: HitType; label: string }[] = [
  { type: 'item', label: 'Work Items' },
  { type: 'session', label: 'Sessions' },
  { type: 'context', label: 'Context Files' },
];

export function showSearch(ctx: FeatureContext, index: SearchIndex): void {
  const qp = vscode.window.createQuickPick<Pick>();
  qp.title = TITLE;
  qp.placeholder =
    'Search work items, sessions and context files — filters: project: label: phase: provider: in:archive before: after: KEY-123';
  qp.matchOnDescription = false;
  qp.matchOnDetail = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let requery: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;
  let disposed = false;

  let partial = false;
  let filters = '';
  const showProgress = (p: IndexProgress | undefined): void => {
    const base = filters ? `${TITLE} — ${filters}` : TITLE;
    qp.title = p ? `${base} — Indexing… ${p.done} of ${p.total}` : partial ? `${base} — index still building` : base;
    qp.busy = p !== undefined;
  };

  const run = async (): Promise<void> => {
    const query = qp.value.trim();
    const mine = ++seq;
    const parsed = parseQuery(query);
    const shown = hasFilters(parsed.filters) ? describeFilters(parsed.filters) : '';
    if (shown !== filters) {
      filters = shown;
      showProgress(index.progress);
    }
    if (!parsed.text && !shown) {
      qp.items = [];
      return;
    }
    const result = await index.search(query, 20);
    if (disposed || mine !== seq) return;
    if (partial !== result.partial) {
      partial = result.partial;
      showProgress(index.progress);
    }
    if (result.hits.length) {
      qp.items = grouped(ctx, result.hits);
    } else {
      const message = result.notReady ? 'The search index is not built yet. Try again in a moment.' : 'Nothing found.';
      qp.items = [{ label: message, alwaysShow: true }];
    }
  };
  const schedule = (ms: number): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void run(), ms);
  };

  const progressListener = index.onDidChangeProgress((p) => {
    showProgress(p);
    // Partial results while building: re-run the query now and then, and once at the end.
    if (!qp.value.trim()) return;
    if (p === undefined) schedule(0);
    else if (!requery) {
      requery = setTimeout(() => {
        requery = undefined;
        schedule(0);
      }, REQUERY_WHILE_INDEXING_MS);
    }
  });
  showProgress(index.progress);

  qp.onDidChangeValue(() => schedule(DEBOUNCE_MS));
  qp.onDidAccept(() => {
    const hit = qp.selectedItems[0]?.hit;
    if (!hit) return;
    qp.hide();
    if (hit.type === 'item') void vscode.commands.executeCommand(OPEN_ITEM_COMMAND, hit.itemId);
    else if (hit.type === 'context') void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(hit.file));
    else
      void vscode.commands.executeCommand(
        OPEN_SESSION_COMMAND,
        hit.file,
        hit.turn >= 0 ? { turn: hit.turn } : undefined,
      );
  });
  qp.onDidHide(() => {
    disposed = true;
    if (timer) clearTimeout(timer);
    if (requery) clearTimeout(requery);
    progressListener.dispose();
    qp.dispose();
  });
  qp.show();
}

function grouped(ctx: FeatureContext, hits: readonly SearchHit[]): Pick[] {
  const out: Pick[] = [];
  for (const g of GROUPS) {
    const of = hits.filter((h) => h.type === g.type);
    if (!of.length) continue;
    out.push({ label: g.label, kind: vscode.QuickPickItemKind.Separator });
    for (const hit of of) out.push(toPick(ctx, hit));
  }
  return out;
}

function toPick(ctx: FeatureContext, hit: SearchHit): Pick {
  if (hit.type === 'item') return itemPick(ctx, hit);
  if (hit.type === 'context') return contextPick(ctx, hit);
  return sessionPick(ctx, hit);
}

function detailOf(hit: SearchHit): string | undefined {
  return hit.snippet ? `${KIND_LABEL[hit.kind] ?? hit.kind}: ${hit.snippet}` : undefined;
}

function itemPick(ctx: FeatureContext, hit: SearchHit): Pick {
  const entry = hit.itemId ? ctx.catalog.item(hit.itemId) : undefined;
  const slug = entry?.projectSlug ?? hit.projectSlug;
  const project = slug
    ? (ctx.catalog.project(slug)?.name ?? ctx.catalog.archivedProject(slug)?.name ?? slug)
    : undefined;
  const key = entry?.key ?? hit.key;
  const title = entry?.title ?? hit.title;
  const labels = hit.labels?.length ? hit.labels.join(', ') : undefined;
  const archived = (entry?.archived ?? hit.archived) ? 'archived' : undefined;
  return {
    label: `$(tasklist) ${key ? `${key} ${title}` : title}`,
    description: [project, entry?.phase, labels, archived].filter(Boolean).join(' · '),
    detail: detailOf(hit),
    alwaysShow: true,
    hit,
  };
}

function contextPick(ctx: FeatureContext, hit: SearchHit): Pick {
  const item = hit.itemId ? ctx.catalog.item(hit.itemId) : undefined;
  const where = item ? (item.key ? `${item.key} ${item.title}` : item.title) : hit.itemId;
  return {
    label: `$(file) ${hit.name ?? hit.title}`,
    description: [where, hit.archived ? 'archived' : undefined].filter(Boolean).join(' · '),
    detail: detailOf(hit),
    alwaysShow: true,
    hit,
  };
}

function sessionPick(ctx: FeatureContext, hit: SearchHit): Pick {
  const entry = ctx.catalog.sessionByFile(hit.file);
  const item = entry?.itemId ? ctx.catalog.item(entry.itemId) : undefined;
  const where = item
    ? `${ctx.catalog.project(item.projectSlug)?.name ?? item.projectSlug} › ${item.title}`
    : entry
      ? 'Inbox'
      : undefined;
  const date = (entry?.updated ?? hit.updated).slice(0, 10);
  const archived = (entry?.archived ?? hit.archived) ? ' · archived' : '';
  return {
    label: `$(comment-discussion) ${entry?.title ?? hit.title}`,
    description: [where, date].filter(Boolean).join(' · ') + archived,
    detail: detailOf(hit),
    alwaysShow: true,
    hit,
  };
}
