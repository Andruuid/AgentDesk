// "AgentDesk: New Session" (S-05): opens a chat panel on a provider session.
// S-05 has one provider, echo. S-18 adds src/providers/registry.ts, which
// resolves `agentdesk.defaultProvider`; Test mode (ExtensionMode.Test, i.e.
// the smoke tests) always stays on echo.

import * as os from 'node:os';
import * as vscode from 'vscode';
import { EchoProvider } from '../../providers/echo/echoProvider';
import type { AgentProvider } from '../../providers/types';
import { ChatPanel } from '../webviews/chatPanel';
import type { Feature, FeatureContext } from './index';

export const NEW_SESSION_COMMAND = 'agentdesk.newSession';

export const chatFeature: Feature = {
  id: 'chat',
  activate(ctx) {
    const panels = new Set<ChatPanel>();
    ctx.extension.subscriptions.push(
      vscode.commands.registerCommand(NEW_SESSION_COMMAND, () => newSession(ctx, panels)),
      { dispose: () => [...panels].forEach((p) => p.dispose()) },
    );
  },
};

export function selectProvider(_ctx: FeatureContext): AgentProvider {
  // Test mode and, until S-18, every mode.
  return new EchoProvider();
}

async function newSession(ctx: FeatureContext, panels: Set<ChatPanel>): Promise<ChatPanel | undefined> {
  const provider = selectProvider(ctx);
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
  try {
    const panel = await ChatPanel.open(ctx.extension, ctx.log, provider, cwd);
    panels.add(panel);
    panel.onDidDispose(() => panels.delete(panel));
    return panel;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.log.error(`New Session failed: ${message}`, err);
    void vscode.window.showErrorMessage(`AgentDesk: could not start a session. ${message}`);
    return undefined;
  }
}
