// `AgentDesk: Search` QuickPick (S-31, build prompt section 6). Live results
// from the on-disk FTS5 index (core/index/searchIndex.ts) as you type,
// debounced; the query runs in the index worker, so the extension host stays
// responsive. While this window builds the index the title shows
// "Indexing… n of m" and results are re-queried as rows arrive (partial
// results). Picking a result opens the session (`agentdesk.openSession`
// with the file path; S-34 adds scroll-to-turn). The QuickPick's own
// filtering is off (`alwaysShow`): the index decides what matches.
// S-32 adds item / context groups, S-34 filter syntax.

import * as vscode from 'vscode';
import type { SearchHit } from '../../core/index/ftsStore';
import type { IndexProgress, SearchIndex } from '../../core/index/searchIndex';
import type { FeatureContext } from '../features/index';
import { OPEN_SESSION_COMMAND } from '../tree/nodes/sessionNode';

export const SEARCH_COMMAND = 'agentdesk.search';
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
};

export function showSearch(ctx: FeatureContext, index: SearchIndex): void {
  const qp = vscode.window.createQuickPick<Pick>();
  qp.title = TITLE;
  qp.placeholder = 'Search session titles and transcripts (tool output included)';
  qp.matchOnDescription = false;
  qp.matchOnDetail = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let requery: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;
  let disposed = false;

  const showProgress = (p: IndexProgress | undefined): void => {
    qp.title = p ? `${TITLE} — Indexing… ${p.done} of ${p.total}` : TITLE;
    qp.busy = p !== undefined;
  };

  const run = async (): Promise<void> => {
    const query = qp.value.trim();
    const mine = ++seq;
    if (!query) {
      qp.items = [];
      return;
    }
    const result = await index.search(query, 50);
    if (disposed || mine !== seq) return;
    if (result.hits.length) {
      qp.items = result.hits.map((hit) => toPick(ctx, hit));
    } else {
      const message = result.notReady
        ? 'The search index is not built yet. Try again in a moment.'
        : 'No matching sessions.';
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
    void vscode.commands.executeCommand(OPEN_SESSION_COMMAND, hit.file);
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

function toPick(ctx: FeatureContext, hit: SearchHit): Pick {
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
    detail: hit.snippet ? `${KIND_LABEL[hit.kind] ?? hit.kind}: ${hit.snippet}` : undefined,
    alwaysShow: true,
    hit,
  };
}
