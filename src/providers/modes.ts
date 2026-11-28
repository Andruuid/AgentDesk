// Chat modes shared by the providers and the chat's mode picker. No vscode
// import.
//
// Vault safety: acceptEdits and bypass are never handed to an SDK (Claude
// `acceptEdits` / `bypassPermissions`, Copilot `allow-all` would skip
// `canUseTool` / `onRequest`, so the vault-leak flaggers would never run).
// The SDKs stay at Claude `default` / Copilot `manual`; the session's
// PermissionBroker pre-approves the kinds below (`setModeRules`), and a
// flagged request still asks. Only `plan` is an SDK mode (Claude
// `permissionMode: 'plan'`, Copilot `rpc.mode.set({ mode: 'plan' })`).

import type { AgentMode, PlanDecision, ToolKind } from './types';

export const AGENT_MODES: readonly AgentMode[] = ['default', 'acceptEdits', 'plan', 'bypass'];
const ALL_KINDS: readonly ToolKind[] = ['read', 'edit', 'shell', 'search', 'web', 'mcp', 'other'];

export function isAgentMode(v: unknown): v is AgentMode {
  return typeof v === 'string' && (AGENT_MODES as readonly string[]).includes(v);
}

/** The tool kinds the PermissionBroker approves without asking in `mode`. */
export function modeRuleKinds(mode: AgentMode): readonly ToolKind[] {
  if (mode === 'acceptEdits') return ['edit'];
  if (mode === 'bypass') return ALL_KINDS;
  return [];
}

/** The mode a plan answer continues in; undefined = stay in plan mode. */
export function modeAfterPlan(decision: PlanDecision): AgentMode | undefined {
  if (decision === 'approveAcceptEdits') return 'acceptEdits';
  if (decision === 'approveDefault') return 'default';
  return undefined;
}

export const KEEP_PLANNING_MESSAGE = 'The user wants to keep planning. Do not make changes yet; refine the plan.';
