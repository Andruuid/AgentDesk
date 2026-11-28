// VS Code's built-in Claude agent as an external agent (S-42). Pure: no fs, no vscode.
//
// What VS Code 1.148 offers (read from the installed build, not guessed):
// - The Claude agent is a chat session type of the agent host, `agent-host-claude`
//   (workbench `AgentSessionProviders.AgentHostClaude`), enabled by the setting
//   `chat.agentHost.claudeAgent.enabled` ("Uses your existing Copilot
//   subscription"). The Copilot Chat extension (copilot-chat 0.76, built in)
//   contributes no Claude command of its own.
// - For every *available* session type the workbench registers
//   `workbench.action.chat.openNewSessionSidebar.<type>` and
//   `workbench.action.chat.openNewSessionEditor.<type>`. Both take
//   `{ prompt, attachedContext?, initialSessionOptions? }`: a new session
//   opens and `prompt` is sent as its first request (if sending fails, VS
//   Code puts it in the input box instead). A type that is not available has
//   no such command, so `getCommands` is the runtime availability check.
// - `workbench.action.chat.open` ({ query, mode, isPartialQuery }) opens the
//   *local* Copilot chat, not the Claude agent, so it is not used here.
//
// Detection prefers the exact agent-host type, sidebar first; any other
// session type with "claude" in its id is accepted as a fallback (e.g. a
// Claude session type contributed by an extension).

export const CLAUDE_AGENT_SESSION_TYPE = 'agent-host-claude';
export const CLAUDE_AGENT_SETTING = 'chat.agentHost.claudeAgent.enabled';
/** The `externalAgent` front-matter value of stubs (S-42). */
export const VSCODE_CLAUDE_AGENT = 'vscode-claude';
/** The `provider` of stub sessions; no AgentDesk provider has this id, so they never run in a chat panel. */
export const VSCODE_CLAUDE_PROVIDER = 'vscode-claude-agent';
export const EXTERNAL_NOTE = 'Transcript in VS Code Chat (Claude agent session), not in AgentDesk.';
/** Tree description of an external session. */
export const EXTERNAL_DESCRIPTION = 'external — transcript in VS Code Chat';

const SIDEBAR = 'workbench.action.chat.openNewSessionSidebar.';
const EDITOR = 'workbench.action.chat.openNewSessionEditor.';

export interface ClaudeAgentCommand {
  /** Command id; argument `{ prompt }`. */
  readonly command: string;
  readonly sessionType: string;
  readonly position: 'sidebar' | 'editor';
}

/** The command that opens a new Claude agent session, from `vscode.commands.getCommands(true)`; undefined when none. */
export function findClaudeAgentCommand(commands: Iterable<string>): ClaudeAgentCommand | undefined {
  const found: ClaudeAgentCommand[] = [];
  for (const command of commands) {
    const position = command.startsWith(SIDEBAR) ? 'sidebar' : command.startsWith(EDITOR) ? 'editor' : undefined;
    if (!position) continue;
    const sessionType = command.slice((position === 'sidebar' ? SIDEBAR : EDITOR).length);
    if (/claude/i.test(sessionType)) found.push({ command, sessionType, position });
  }
  const rank = (c: ClaudeAgentCommand): number =>
    (c.sessionType === CLAUDE_AGENT_SESSION_TYPE ? 0 : 2) + (c.position === 'sidebar' ? 0 : 1);
  return found.sort((a, b) => rank(a) - rank(b) || a.command.localeCompare(b.command))[0];
}

export interface ExternalPromptInput {
  /** Item label, e.g. "SHOP-482 Checkout rounding". */
  readonly itemLabel: string;
  /** Folder the work happens in (worktree or repo). */
  readonly cwd?: string;
  /** The item's system context (S-20 itemPlace: item, notes, context files, handoff, pins). */
  readonly systemContext: string;
}

/** The first prompt of the external session: a short instruction, then the item's context. */
export function externalAgentPrompt(input: ExternalPromptInput): string {
  const where = input.cwd ? ` The code is in ${input.cwd}.` : '';
  return [
    `I'm working on the work item "${input.itemLabel}" (tracked in AgentDesk).${where}`,
    'Its context follows. Read it, then reply with a short summary of the task and wait for my instructions before changing anything.',
    '',
    input.systemContext.trim(),
    '',
  ].join('\n');
}
