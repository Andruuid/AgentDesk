// What a Copilot SDK session may do before S-36 brings approval prompts
// (S-35). Pure apart from the PathPolicy's realpath: reads inside the
// session folder or its context folders are approved, everything else
// (writes, shell commands, URLs, MCP and custom tools, memory, hooks) is
// rejected with a reason the model sees. Each decision is reported as a
// `permissionResolved` event (`by: 'rule'`) so the transcript shows it.

import type { PathPolicy } from '../../core/agent/pathPolicy';
import type { AgentEvent, ToolKind } from '../types';

/** The fields of an SDK `PermissionRequest` this policy reads. */
export interface SdkPermissionRequest {
  kind: string;
  toolCallId?: string;
  path?: string;
  resolvedPath?: string;
  fileName?: string;
  fullCommandText?: string;
  url?: string;
  toolName?: string;
  intention?: string;
  managedApprovalRequired?: boolean;
}

export type SdkPermissionResult = { kind: 'approve-once' } | { kind: 'reject'; feedback: string };

export const READ_ONLY_FEEDBACK =
  'This AgentDesk session can only read files in its folder and its context folders: file edits, shell commands, web requests and other tools are turned off. Answer from what you can read, and say which change you would make.';

export async function decidePermission(
  req: SdkPermissionRequest,
  policy: PathPolicy,
  requestId: string,
): Promise<{ result: SdkPermissionResult; event: AgentEvent }> {
  const kind = toolKind(req.kind);
  const path = req.resolvedPath ?? req.path ?? req.fileName;
  const command = req.fullCommandText;
  const title = req.intention?.trim() || titleFor(req);
  const event = (decision: 'allow' | 'deny'): AgentEvent => ({
    type: 'permissionResolved',
    requestId,
    decision,
    by: 'rule',
    kind,
    title,
    ...(path ? { path } : {}),
    ...(command ? { command } : {}),
  });
  if (req.kind === 'read' && path && req.managedApprovalRequired !== true) {
    const decision = await policy.resolve(path, 'read');
    if (decision.ok) return { result: { kind: 'approve-once' }, event: event('allow') };
    return { result: { kind: 'reject', feedback: `${decision.reason}. ${READ_ONLY_FEEDBACK}` }, event: event('deny') };
  }
  return { result: { kind: 'reject', feedback: READ_ONLY_FEEDBACK }, event: event('deny') };
}

export function toolKind(kind: string): ToolKind {
  switch (kind) {
    case 'read':
      return 'read';
    case 'write':
      return 'edit';
    case 'shell':
      return 'shell';
    case 'url':
      return 'web';
    case 'mcp':
      return 'mcp';
    default:
      return 'other';
  }
}

function titleFor(req: SdkPermissionRequest): string {
  switch (req.kind) {
    case 'read':
      return `Read ${req.path ?? 'a file'}`;
    case 'write':
      return `Edit ${req.fileName ?? 'a file'}`;
    case 'shell':
      return `Run ${req.fullCommandText ?? 'a shell command'}`;
    case 'url':
      return `Fetch ${req.url ?? 'a URL'}`;
    default:
      return req.toolName ? `Use ${req.toolName}` : `Use a ${req.kind} tool`;
  }
}
