// "AgentDesk: Open Settings": the settings page (webviews/settingsPanel.ts),
// one panel per window; running the command again reveals it. Also the gear
// in the AgentDesk tree's title bar. Provider status and models come from the
// chat feature's registry (chatProviderRegistry).

import * as vscode from 'vscode';
import { SettingsPanel } from '../webviews/settingsPanel';
import { chatProviderRegistry } from './chat';
import type { Feature } from './index';

export const OPEN_SETTINGS_COMMAND = 'agentdesk.openSettings';

export const settingsFeature: Feature = {
  id: 'settings',
  activate(ctx) {
    let panel: SettingsPanel | undefined;
    const open = (): void => {
      if (panel) return panel.reveal();
      const created = SettingsPanel.create({
        extension: ctx.extension,
        log: ctx.log,
        registry: chatProviderRegistry,
      });
      created.onDidDispose(() => {
        if (panel === created) panel = undefined;
      });
      panel = created;
    };
    ctx.extension.subscriptions.push(vscode.commands.registerCommand(OPEN_SETTINGS_COMMAND, open), {
      dispose: () => panel?.dispose(),
    });
  },
};
