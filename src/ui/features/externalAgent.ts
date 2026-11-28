// "Open in VS Code Claude Agent" (S-42): the Copilot-billed escape hatch to
// VS Code's built-in Claude agent (command ids and how they were found:
// core/session/externalAgent.ts).
//
// - Availability is checked at runtime with `vscode.commands.getCommands`
//   (on activation, a little later — the agent host registers its session
//   types after startup — on extension and `chat.*` setting changes, and on
//   every run). It sets the context key `agentdesk.claudeAgentAvailable`,
//   which hides the item menu entry and the palette command when false.
// - The command builds the item's context with S-20's `itemPlace` (item,
//   notes, context files, S-26 handoff, S-13 pins), opens a new Claude agent
//   session with it as the first prompt (VS Code sends it). If that fails,
//   the prompt goes on the clipboard, the agent view is opened empty and a
//   notice says to paste.
// - It then records a stub session in the item's `sessions/` (S-19 writer,
//   no turns): `kind: external`, `externalAgent: vscode-claude`, a note on
//   where the transcript lives, `billing: copilot`.
// - Opening a stub (tree click, search, Today, item panel — chat.ts
//   redirects `agentdesk.openSession`) shows a notice with "Show Agent
//   Sessions" (VS Code's sessions list) and "Open Again" (a new agent
//   session for the item, recorded as another stub). It never opens a chat
//   panel: the stub has no transcript and no AgentDesk provider.

import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import {
  CLAUDE_AGENT_SETTING,
  EXTERNAL_NOTE,
  VSCODE_CLAUDE_AGENT,
  VSCODE_CLAUDE_PROVIDER,
  externalAgentPrompt,
  findClaudeAgentCommand,
  type ClaudeAgentCommand,
} from '../../core/session/externalAgent';
import { newSessionMeta } from '../../core/session/sessionFile';
import { type ItemEntry, itemLabel } from '../../core/vault/itemRepo';
import { itemSessionsDir, SessionFileWriter } from '../../core/vault/sessionRepo';
import { VaultLockedError } from '../../core/vault/writeLock';
import { itemPlace } from '../chat/sessionContext';
import { notifyCatalog } from '../chat/sessionPersistence';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { ItemNode } from '../tree/nodes/itemNode';
import { ProjectNode } from '../tree/nodes/projectNode';
import { OPEN_EXTERNAL_SESSION_COMMAND, SessionNode } from '../tree/nodes/sessionNode';
import type { Feature, FeatureContext } from './index';
import { pickItem } from './items';
import { EDIT_PROJECT_COMMAND } from './projects';

export const OPEN_IN_CLAUDE_AGENT_COMMAND = 'agentdesk.openInClaudeAgent';
export const CLAUDE_AGENT_CONTEXT_KEY = 'agentdesk.claudeAgentAvailable';
export { OPEN_EXTERNAL_SESSION_COMMAND };

/** VS Code's list of agent sessions (exists in 1.148; checked before use). */
const AGENT_SESSIONS_VIEW_COMMAND = 'workbench.action.chat.focusAgentSessionsViewer';
const RECHECK_AFTER_MS = [5_000, 30_000];

export const externalAgentFeature: Feature = {
  id: 'externalAgent',
  activate(ctx) {
    const agent = new ClaudeAgentDetector(ctx);
    const timers = RECHECK_AFTER_MS.map((ms) => setTimeout(() => void agent.detect(), ms));
    void agent.detect();
    ctx.extension.subscriptions.push(
      { dispose: () => timers.forEach(clearTimeout) },
      vscode.extensions.onDidChange(() => void agent.detect()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('chat')) void agent.detect();
      }),
      vscode.commands.registerCommand(OPEN_IN_CLAUDE_AGENT_COMMAND, (arg?: AgentDeskNode | string) =>
        openInClaudeAgent(ctx, agent, arg),
      ),
      vscode.commands.registerCommand(OPEN_EXTERNAL_SESSION_COMMAND, (arg?: SessionNode | string) =>
        showExternalSession(ctx, agent, arg),
      ),
    );
  },
};

class ClaudeAgentDetector {
  private available: boolean | undefined;

  constructor(private readonly ctx: FeatureContext) {}

  /** The Claude agent's open command now; updates the context key when availability changed. */
  async detect(): Promise<ClaudeAgentCommand | undefined> {
    let found: ClaudeAgentCommand | undefined;
    try {
      found = findClaudeAgentCommand(await vscode.commands.getCommands(true));
    } catch (err) {
      this.ctx.log.warn(
        `Checking for VS Code's Claude agent failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (this.available !== !!found) {
      this.available = !!found;
      void vscode.commands.executeCommand('setContext', CLAUDE_AGENT_CONTEXT_KEY, this.available);
      this.ctx.log.info(
        found ? `VS Code's Claude agent is available (${found.command}).` : "VS Code's Claude agent is not available.",
      );
    }
    return found;
  }
}

async function itemOf(ctx: FeatureContext, arg: AgentDeskNode | string | undefined): Promise<ItemEntry | undefined> {
  await ctx.catalog.ready();
  if (arg instanceof ItemNode) return ctx.catalog.item(arg.entry.id);
  if (typeof arg === 'string') return ctx.catalog.item(arg);
  return ctx.activeItem.get() ?? (await pickItem(ctx, 'Open in VS Code Claude Agent'));
}

async function openInClaudeAgent(
  ctx: FeatureContext,
  agent: ClaudeAgentDetector,
  arg?: AgentDeskNode | string,
): Promise<void> {
  const item = await itemOf(ctx, arg);
  if (!item) return;
  const command = await agent.detect();
  if (!command) {
    const open = 'Open Setting';
    const picked = await vscode.window.showWarningMessage(
      `AgentDesk: VS Code's Claude agent is not available. Enable it with the setting "${CLAUDE_AGENT_SETTING}" (needs a Copilot plan).`,
      open,
    );
    if (picked === open) void vscode.commands.executeCommand('workbench.action.openSettings', CLAUDE_AGENT_SETTING);
    return;
  }
  const project = ctx.catalog.project(item.projectSlug);
  const placed = await itemPlace(item, project);
  if (!placed.ok) {
    const edit = 'Edit Project';
    void vscode.window.showWarningMessage(`AgentDesk: ${placed.message}`, edit).then((picked) => {
      if (picked === edit)
        void vscode.commands.executeCommand(EDIT_PROJECT_COMMAND, project && new ProjectNode(project));
    });
    return;
  }
  const label = itemLabel(item);
  const prompt = externalAgentPrompt({
    itemLabel: label,
    cwd: placed.place.cwd,
    systemContext: placed.place.systemContext,
  });

  let opened = false;
  try {
    // Returns the new session's resource, undefined when VS Code could not open it.
    opened = (await vscode.commands.executeCommand<unknown>(command.command, { prompt })) !== undefined;
  } catch (err) {
    ctx.log.warn(`Opening the Claude agent with a prompt failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!opened) {
    await vscode.env.clipboard.writeText(prompt);
    try {
      await vscode.commands.executeCommand(command.command);
    } catch (err) {
      ctx.log.warn(`Opening the Claude agent failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    void vscode.window.showInformationMessage(
      `AgentDesk: the context of "${label}" is on the clipboard. Paste it into the Claude agent as your first message.`,
    );
  }
  await recordStub(ctx, item, label);
}

/** Writes the external stub session (no turns) into the item's `sessions/`. */
async function recordStub(ctx: FeatureContext, item: ItemEntry, label: string): Promise<void> {
  const meta = {
    ...newSessionMeta({
      id: randomUUID(),
      provider: VSCODE_CLAUDE_PROVIDER,
      workItem: item.id,
      title: `${label} (VS Code Claude Agent)`,
    }),
    billing: 'copilot',
    kind: 'external',
    externalAgent: VSCODE_CLAUDE_AGENT,
    externalNote: EXTERNAL_NOTE,
  };
  try {
    const writer = new SessionFileWriter(itemSessionsDir(item.dir), {
      writeLock: ctx.writeLock,
      vaultLock: ctx.vaultLock,
    });
    await notifyCatalog(ctx.catalog, await writer.save({ meta, turns: [] }));
  } catch (err) {
    const message =
      err instanceof VaultLockedError ? 'the vault is write-locked' : err instanceof Error ? err.message : String(err);
    ctx.log.error(`Recording the external Claude agent session failed: ${message}`, err);
    void vscode.window.showWarningMessage(
      `AgentDesk: the Claude agent opened, but its session was not recorded in the vault (${message}).`,
    );
  }
}

async function showExternalSession(
  ctx: FeatureContext,
  agent: ClaudeAgentDetector,
  arg?: SessionNode | string,
): Promise<void> {
  await ctx.catalog.ready();
  const entry =
    arg instanceof SessionNode ? arg.entry : typeof arg === 'string' ? ctx.catalog.sessionByFile(arg) : undefined;
  if (!entry) return;
  const show = 'Show Agent Sessions';
  const again = 'Open Again';
  const available = (await vscode.commands.getCommands(true)).includes(AGENT_SESSIONS_VIEW_COMMAND);
  const actions = [...(available ? [show] : []), ...(entry.itemId ? [again] : [])];
  const picked = await vscode.window.showInformationMessage(
    `AgentDesk: "${entry.title}" ran in VS Code's Claude agent. ${entry.externalNote ?? EXTERNAL_NOTE}`,
    ...actions,
  );
  if (picked === show) await vscode.commands.executeCommand(AGENT_SESSIONS_VIEW_COMMAND);
  else if (picked === again && entry.itemId) await openInClaudeAgent(ctx, agent, entry.itemId);
}
