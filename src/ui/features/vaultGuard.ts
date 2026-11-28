// Git-guard UI (S-02). Checks the vault on activation, whenever
// `agentdesk.vaultPath` changes and after projects were written (S-03), drives ctx.writeLock, shows a modal error
// when blocked and a "write-locked" line at the top of the tree.
// Performance rule 1: the check runs in the background, never awaited here.

import * as vscode from 'vscode';
import { checkVaultPath } from '../../core/git/gitGuard';
import { listProjects, resolveVaultPath, vaultExists } from '../../core/vault/vaultReader';
import { ROOT_KIND } from '../tree/agentDeskTree';
import { MessageNode } from '../tree/nodes/messageNode';
import type { Feature, FeatureContext } from './index';

export const vaultGuardFeature: Feature = {
  id: 'vaultGuard',
  activate(ctx) {
    let generation = 0;
    let lastShown: string | undefined;

    const run = async (): Promise<void> => {
      const mine = ++generation;
      const root = ctx.vaultRoot();
      if (ctx.writeLock.isWritable) {
        ctx.writeLock.lock('checking', 'Checking that the vault is outside any git repository…');
      }
      const result = await checkVaultPath(root, { repoPaths: await projectRepos(ctx, root) });
      if (mine !== generation) return; // a newer check is running
      if (result.ok) {
        ctx.writeLock.unlock();
        lastShown = undefined;
        ctx.log.info(`Git-guard: vault ${root} is outside git (checked ${result.checkedPath})`);
        return;
      }
      ctx.writeLock.lock(result.code, result.message);
      ctx.log.error(`Git-guard: vault write-locked: ${result.message}`);
      const key = `${root}\u0000${result.message}`;
      if (key === lastShown) return;
      lastShown = key;
      void vscode.window
        .showErrorMessage(
          'AgentDesk: vault writes are blocked',
          {
            modal: true,
            detail: `${result.message}\n\nThe vault must be outside every git working tree so its content can never be pushed. Set agentdesk.vaultPath to a folder outside git.`,
          },
          'Open Settings',
        )
        .then((choice) => {
          if (choice === 'Open Settings') {
            void vscode.commands.executeCommand('workbench.action.openSettings', 'agentdesk.vaultPath');
          }
        });
    };

    const start = (): void => {
      run().catch((err: unknown) => {
        ctx.writeLock.lock('git-error', `git-guard failed: ${err instanceof Error ? err.message : String(err)}`);
        ctx.log.error('Git-guard failed', err);
      });
    };

    const lockListener = ctx.writeLock.onDidChange(() => ctx.tree.refresh());
    ctx.extension.subscriptions.push(
      { dispose: () => lockListener.dispose() },
      ctx.onDidChangeVaultRoot(start),
      ctx.onDidChangeProjects(start), // S-03: repos[] of a new project must be checked too
      ctx.tree.registerChildren(
        ROOT_KIND,
        () => {
          const s = ctx.writeLock.state;
          if (!s.locked || s.code === 'checking') return [];
          return [new MessageNode('Vault write-locked', 'error', s.reason)];
        },
        5,
      ),
    );
    start();
  },
};

/** `repos[]` of every readable project.md; empty when the vault doesn't exist yet. */
async function projectRepos(ctx: FeatureContext, root: string): Promise<string[]> {
  try {
    if (!(await vaultExists(root))) return [];
    const projects = await listProjects(root);
    return projects
      .flatMap((p) => p.project?.repos ?? [])
      .filter((r) => r.trim() !== '')
      .map((r) => resolveVaultPath(r)); // expands ~ like the vault setting
  } catch (err) {
    ctx.log.warn('Git-guard: could not read project repos', err);
    return [];
  }
}
