// Session notifications (S-21, section 7.6). Only the owning window
// notifies: changes come from this window's status bus (its own panels).
// A session that finishes, fails or needs input while its panel is not
// visible and focused shows a notification with "Open", unless
// `agentdesk.notifications` is off or the project has `notify: false`
// (core/workflow/notifyPolicy.ts decides).

import * as vscode from 'vscode';
import { notifyMessage, notifyReason, shouldNotify } from '../../core/workflow/notifyPolicy';
import { OPEN_SESSION_COMMAND } from '../tree/nodes/sessionNode';
import type { Feature, FeatureContext } from './index';

const OPEN = 'Open';

export const notificationsFeature: Feature = {
  id: 'notifications',
  activate(ctx) {
    ctx.extension.subscriptions.push(
      ctx.statusBus.onDidChangeLocal((c) => {
        const reason = notifyReason(c.previous, c.status, c.cause);
        if (!reason) return;
        const open = ctx.openSessions.get(c.sessionId);
        const notify = shouldNotify(reason, {
          panelFocused: open?.focused() ?? false,
          settingEnabled: vscode.workspace.getConfiguration('agentdesk').get<boolean>('notifications', true),
          projectNotify: projectNotify(ctx, c.info.workItem),
        });
        if (!notify) return;
        const message = notifyMessage(reason, c.info.title ?? 'A session');
        const shown =
          reason === 'finished'
            ? vscode.window.showInformationMessage(message, OPEN)
            : vscode.window.showWarningMessage(message, OPEN);
        void shown.then((picked) => {
          if (picked !== OPEN) return;
          const panel = ctx.openSessions.get(c.sessionId);
          if (panel) return panel.reveal();
          // The panel was closed meanwhile: reopen the saved session.
          const file = ctx.catalog.sessionById(c.sessionId)?.file;
          if (file) void vscode.commands.executeCommand(OPEN_SESSION_COMMAND, file);
        });
      }),
    );
  },
};

function projectNotify(ctx: FeatureContext, workItem: string | undefined): boolean | undefined {
  if (!workItem) return undefined;
  const slug = ctx.catalog.item(workItem)?.projectSlug ?? workItem.split('/')[0];
  return slug ? ctx.catalog.project(slug)?.project?.notify : undefined;
}
