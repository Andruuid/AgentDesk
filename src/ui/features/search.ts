// Search feature (S-31): the `agentdesk.search` command (Ctrl+Alt+F /
// Cmd+Alt+F) and the search index of this window. The index lives in
// `<globalStorage>/index/search-v1.sqlite`; the window holding
// `<globalStorage>/runtime/index.lock` writes it from its worker, the others
// read it (see core/index/searchIndex.ts). After the catalog's first load
// the writer indexes every session file not yet indexed or changed since;
// afterwards catalog session deltas are re-indexed (S-32 replaces this with
// the manifest-based incremental updater).

import * as path from 'node:path';
import * as vscode from 'vscode';
import { INDEX_FILE_NAME } from '../../core/index/ftsStore';
import type { SessionRef } from '../../core/index/indexDocuments';
import { SearchIndex } from '../../core/index/searchIndex';
import type { SessionEntry } from '../../core/vault/sessionRepo';
import { SEARCH_COMMAND, showSearch } from '../search/searchQuickPick';
import type { Feature } from './index';

const DELTA_DEBOUNCE_MS = 500;

export const searchFeature: Feature = {
  id: 'search',
  activate(ctx) {
    const storage = ctx.extension.globalStorageUri.fsPath;
    const index = new SearchIndex({
      workerFile: ctx.extension.asAbsolutePath(path.join('dist', 'indexWorker.js')),
      dbFile: path.join(storage, 'index', INDEX_FILE_NAME),
      lockFile: path.join(storage, 'runtime', 'index.lock'),
      listSessions: () => ctx.catalog.allSessions().map(toRef),
      log: {
        info: (m) => ctx.log.info(m),
        warn: (m) => ctx.log.warn(m),
        error: (m, err) => ctx.log.error(m, err),
      },
    });

    // Catalog deltas, coalesced. Ids are pathKey(file).
    const changed = new Set<string>();
    const removed = new Set<string>();
    let full = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = (): void => {
      timer = undefined;
      if (full) {
        full = false;
        changed.clear();
        removed.clear();
        index.syncAll();
        return;
      }
      const refs: SessionRef[] = [];
      for (const id of changed) {
        const entry = ctx.catalog.sessionByFile(id);
        if (entry) refs.push(toRef(entry));
        else removed.add(id);
      }
      index.sessionsChanged(refs, [...removed]);
      changed.clear();
      removed.clear();
    };
    const catalogListener = ctx.catalog.onDidChange((change) => {
      if (change.reset) full = true;
      else if (change.sessions) {
        for (const id of [...change.sessions.added, ...change.sessions.changed]) {
          changed.add(id);
          removed.delete(id);
        }
        for (const id of change.sessions.removed) {
          removed.add(id);
          changed.delete(id);
        }
      } else return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, DELTA_DEBOUNCE_MS);
    });

    ctx.extension.subscriptions.push(
      { dispose: () => (catalogListener.dispose(), timer && clearTimeout(timer), index.dispose()) },
      vscode.commands.registerCommand(SEARCH_COMMAND, () => showSearch(ctx, index)),
    );

    // Not awaited: the first build starts once the catalog has loaded.
    void ctx.catalog
      .ready()
      .then(() => index.start())
      .catch((err: unknown) => ctx.log.error('Search index failed to start', err));
  },
};

function toRef(e: SessionEntry): SessionRef {
  return { file: e.file, id: e.id, title: e.title, updated: e.updated, archived: e.archived };
}
