// Quick switcher feature (S-30): the `agentdesk.quickSwitch` command
// (Ctrl+Alt+P, the status bar click via STATUS_BAR_CLICK_COMMAND) and, on
// activation, the pending-open handoff: a window opened by the switcher
// (reload or new window) takes its note and opens the item's last session.

import * as vscode from 'vscode';
import { openHere, QUICK_SWITCH_COMMAND, quickSwitch, runtimeDir } from '../switcher/quickSwitcher';
import { takePendingOpen } from '../switcher/pendingOpen';
import type { Feature, FeatureContext } from './index';

export const switcherFeature: Feature = {
  id: 'switcher',
  activate(ctx) {
    ctx.extension.subscriptions.push(
      vscode.commands.registerCommand(QUICK_SWITCH_COMMAND, () =>
        quickSwitch(ctx).catch((err: unknown) => {
          ctx.log.error('Quick switcher failed', err);
          void vscode.window.showErrorMessage(
            `AgentDesk: quick switch failed. ${err instanceof Error ? err.message : String(err)}`,
          );
        }),
      ),
    );
    // Not awaited: the handoff must not hold up the other features.
    void resumePendingOpen(ctx).catch((err: unknown) => ctx.log.error('Quick switcher: pending open failed', err));
  },
};

async function resumePendingOpen(ctx: FeatureContext): Promise<void> {
  const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  if (!folders.length) return;
  const note = await takePendingOpen(runtimeDir(ctx), folders);
  if (!note) return;
  await ctx.catalog.ready();
  if (!ctx.catalog.item(note.itemId)) {
    ctx.log.warn(`Quick switcher: work item ${note.itemId} is no longer in the vault.`);
    return;
  }
  // The noted file may have moved meanwhile; then the item's newest session.
  const sessionFile =
    note.sessionFile && ctx.catalog.sessionByFile(note.sessionFile)
      ? note.sessionFile
      : ctx.catalog.sessionsOfItem(note.itemId)[0]?.file;
  ctx.log.info(`Quick switcher: opening ${sessionFile ?? note.itemId} after the folder switch.`);
  await openHere(ctx, note.itemId, sessionFile);
}
