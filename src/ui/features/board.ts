// "AgentDesk: Open Board" (S-10): one kanban board panel per window;
// running the command again reveals it. S-11: filters and live dots
// (ctx.liveStatus). S-12: "Item details…" in the card menu opens the detail panel
// (OPEN_ITEM_COMMAND); a card click opens the chat (handled in BoardPanel).
// S-16: the search box uses ctx.search; Restore on archived cards runs RESTORE_COMMAND.

import * as vscode from 'vscode';
import { BoardPanel } from '../webviews/boardPanel';
import { RESTORE_COMMAND } from './archive';
import type { Feature } from './index';
import { OPEN_ITEM_COMMAND } from './itemPanel';
import { configuredPhases } from './items';

export const OPEN_BOARD_COMMAND = 'agentdesk.openBoard';

export const boardFeature: Feature = {
  id: 'board',
  activate(ctx) {
    let panel: BoardPanel | undefined;
    const warned = new Set<string>();
    const warnOnce = (w: string): void => {
      if (warned.has(w)) return;
      warned.add(w);
      ctx.log.warn(w);
    };
    const open = (): void => {
      if (panel) return panel.reveal();
      const created = BoardPanel.create({
        extension: ctx.extension,
        log: ctx.log,
        catalog: ctx.catalog,
        writeLock: ctx.writeLock,
        vaultLock: ctx.vaultLock,
        liveStatus: ctx.liveStatus,
        phases: () => configuredPhases(warnOnce),
        itemChanged: (file) => ctx.catalog.applyChanges([{ path: file, kind: 'changed' }]),
        openItem: (itemId) => void vscode.commands.executeCommand(OPEN_ITEM_COMMAND, itemId),
        search: ctx.search,
        restore: (itemId) => void vscode.commands.executeCommand(RESTORE_COMMAND, itemId),
      });
      created.onDidDispose(() => {
        if (panel === created) panel = undefined;
      });
      panel = created;
    };
    ctx.extension.subscriptions.push(vscode.commands.registerCommand(OPEN_BOARD_COMMAND, open), {
      dispose: () => panel?.dispose(),
    });
  },
};
