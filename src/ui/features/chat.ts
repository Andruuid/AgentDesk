// "AgentDesk: New Session" (S-05): opens a chat panel on a provider session.
// S-18: the provider comes from the registry, resolved from
// `agentdesk.defaultProvider` (copilot = vscode.lm). Test mode
// (ExtensionMode.Test, i.e. the smoke tests) always stays on echo.

import * as os from 'node:os';
import * as vscode from 'vscode';
import { EchoProvider } from '../../providers/echo/echoProvider';
import { LmProvider } from '../../providers/lm/lmProvider';
import { ProviderRegistry, type ResolvedProvider } from '../../providers/registry';
import { LastEditorTracker } from '../chat/insertAtCursor';
import { ChatPanel } from '../webviews/chatPanel';
import type { Feature, FeatureContext } from './index';

export const NEW_SESSION_COMMAND = 'agentdesk.newSession';

export const chatFeature: Feature = {
  id: 'chat',
  activate(ctx) {
    const panels = new Set<ChatPanel>();
    const editors = new LastEditorTracker();
    const registry = new ProviderRegistry([new LmProvider(), new EchoProvider()]);
    ctx.extension.subscriptions.push(
      editors,
      vscode.commands.registerCommand(NEW_SESSION_COMMAND, () => newSession(ctx, registry, editors, panels)),
      { dispose: () => [...panels].forEach((p) => p.dispose()) },
    );
  },
};

export async function selectProvider(ctx: FeatureContext, registry: ProviderRegistry): Promise<ResolvedProvider> {
  if (ctx.extension.extensionMode === vscode.ExtensionMode.Test) return { provider: registry.get('echo')! };
  return registry.resolve(vscode.workspace.getConfiguration('agentdesk').get('defaultProvider'));
}

async function newSession(
  ctx: FeatureContext,
  registry: ProviderRegistry,
  editors: LastEditorTracker,
  panels: Set<ChatPanel>,
): Promise<ChatPanel | undefined> {
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
  try {
    const { provider, notice } = await selectProvider(ctx, registry);
    if (notice) ctx.log.info(notice);
    const panel = await ChatPanel.open({ extension: ctx.extension, log: ctx.log, provider, cwd, editors, notice });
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
