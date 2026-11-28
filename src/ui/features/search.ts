// Search feature (S-31, S-32): the `agentdesk.search` command (Ctrl+Alt+F /
// Cmd+Alt+F), `agentdesk.rebuildSearchIndex` and the search index of this
// window. The index lives in `<globalStorage>/index/search-v1.sqlite`; the
// window holding `<globalStorage>/runtime/index.lock` writes it from its
// worker, the others read it (see core/index/searchIndex.ts). After the
// catalog's first load the writer scans the vault (only new or changed files
// are read); afterwards every raw watcher batch the catalog receives is
// forwarded, so only those paths are re-checked (core/index/indexUpdater.ts).
// A vault switch (catalog reset) triggers a full pass again.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { INDEX_FILE_NAME } from '../../core/index/ftsStore';
import { SearchIndex } from '../../core/index/searchIndex';
import { SEARCH_COMMAND, showSearch } from '../search/searchQuickPick';
import type { Feature } from './index';

export const REBUILD_SEARCH_INDEX_COMMAND = 'agentdesk.rebuildSearchIndex';

export const searchFeature: Feature = {
  id: 'search',
  activate(ctx) {
    const storage = ctx.extension.globalStorageUri.fsPath;
    const index = new SearchIndex({
      workerFile: ctx.extension.asAbsolutePath(path.join('dist', 'indexWorker.js')),
      dbFile: path.join(storage, 'index', INDEX_FILE_NAME),
      lockFile: path.join(storage, 'runtime', 'index.lock'),
      vaultRoot: () => ctx.catalog.root ?? ctx.vaultRoot(),
      log: {
        info: (m) => ctx.log.info(m),
        warn: (m) => ctx.log.warn(m),
        error: (m, err) => ctx.log.error(m, err),
      },
    });

    const fileListener = ctx.catalog.onDidReceiveFileChanges((changes) => index.filesChanged(changes));
    const catalogListener = ctx.catalog.onDidChange((change) => {
      if (change.reset) index.syncAll();
    });

    ctx.extension.subscriptions.push(
      { dispose: () => (fileListener.dispose(), catalogListener.dispose(), index.dispose()) },
      ctx.search.provide(index),
      vscode.commands.registerCommand(SEARCH_COMMAND, () => showSearch(ctx, index)),
      vscode.commands.registerCommand(REBUILD_SEARCH_INDEX_COMMAND, () => {
        if (index.rebuild()) {
          void vscode.window.showInformationMessage('AgentDesk: Rebuilding the search index in the background.');
        } else {
          void vscode.window.showInformationMessage(
            'AgentDesk: Another AgentDesk window maintains the search index. Run "Rebuild Search Index" there, or close it and try again.',
          );
        }
      }),
    );

    // Not awaited: the first build starts once the catalog has loaded.
    void ctx.catalog
      .ready()
      .then(() => index.start())
      .catch((err: unknown) => ctx.log.error('Search index failed to start', err));
  },
};
