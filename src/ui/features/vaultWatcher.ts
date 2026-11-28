// Vault watcher (S-04): feeds file-system events into ctx.catalog through a
// ChangeBatcher, so hand edits reach the catalog and the tree within ~0.5 s.
//
// The vault is outside the workspace, so the watcher uses a RelativePattern
// on the vault folder. When `agentdesk.vaultPath` changes, the old watcher
// and its pending batch are dropped and the catalog reloads from the new path.
// A watcher started on a vault folder that did not exist yet is restarted
// once the catalog sees the folder appear.

import * as vscode from 'vscode';
import { isAtomicTempFile } from '../../core/vault/atomicWrite';
import { ChangeBatcher } from '../../core/vault/changeBatcher';
import type { Feature, FeatureContext } from './index';

export const vaultWatcherFeature: Feature = {
  id: 'vaultWatcher',
  activate(ctx) {
    let current: vscode.Disposable | undefined;
    let watchedRoot = '';

    const watchRoot = (root: string): void => {
      current?.dispose();
      watchedRoot = root;
      current = watch(ctx, root);
    };
    const start = (root: string): void => {
      void ctx.catalog.load(root);
      watchRoot(root);
    };

    const catalogListener = ctx.catalog.onDidChange((change) => {
      if (change.vaultExistsChanged && ctx.catalog.vaultExists && change.root === watchedRoot) watchRoot(watchedRoot);
    });
    ctx.extension.subscriptions.push(ctx.onDidChangeVaultRoot(start), {
      dispose: () => {
        catalogListener.dispose();
        current?.dispose();
      },
    });
    start(ctx.vaultRoot());
  },
};

function watch(ctx: FeatureContext, root: string): vscode.Disposable {
  const batcher = new ChangeBatcher((changes) => void ctx.catalog.applyChanges(changes), {
    ignore: isAtomicTempFile,
  });
  const disposables: vscode.Disposable[] = [{ dispose: () => batcher.dispose() }];
  try {
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(root), '**/*'));
    disposables.push(
      watcher,
      watcher.onDidCreate((uri) => batcher.push(uri.fsPath, 'created')),
      watcher.onDidChange((uri) => batcher.push(uri.fsPath, 'changed')),
      watcher.onDidDelete((uri) => batcher.push(uri.fsPath, 'deleted')),
    );
    ctx.log.info(`Vault watcher: watching ${root}`);
  } catch (err) {
    ctx.log.error(`Vault watcher: cannot watch ${root}; use Refresh to pick up hand edits`, err);
  }
  return new vscode.Disposable(() => disposables.forEach((d) => d.dispose()));
}
