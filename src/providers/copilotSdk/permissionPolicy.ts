// Copilot SDK permission requests -> AgentDesk prompts (S-36; S-35 had a
// read-only rule). Pure apart from the PathPolicy's realpath; the shapes are
// `PermissionRequest*` of `@microsoft/copilot-sdk` 2.0.4
// (dist/generated/session-events.d.ts).
//
// - `read` inside the session folder or its context folders: approved by
//   rule (`permissionResolved { by: 'rule' }`), no prompt, as the vscode.lm
//   tools do. Any other read asks.
// - `write`, `shell`, `url`, `mcp`, `custom-tool`: an inline prompt through
//   the session's PermissionBroker (Approve / Deny / Always), classified by
//   request kind, never by tool name (shell tool names vary, S-00 finding 5).
//   A write carries the SDK's diff and the proposed content (for S-24's
//   vault-content check); every file path of a multi-file write and the
//   paths the SDK found in a shell command go to the flaggers as `paths`,
//   the command text as `command`. A vault-targeting write or a command
//   naming a vault path is flagged there and never auto-approved.
// - `managedApprovalRequired` (managed policy wants a human): never approved
//   by a rule — a read in the session folder asks, and the request is
//   flagged so "Always" can't cover it.
// - "Always" is AgentDesk's session rule per kind (the broker); the SDK is
//   always answered `approve-once`, never `approve-for-session`, location
//   or permanent: so the SDK asks again for every later request and each
//   one still passes the vault flaggers.
// - `memory`, `hook`, extension and workflow requests (and unknown kinds)
//   are rejected by rule: AgentDesk offers no UI for them.
// - An approved write returns its before/after per file (`proposed`), so
//   the session can report the applied edit with its pre-edit content.

import * as path from 'node:path';
import type { PathPolicy } from '../../core/agent/pathPolicy';
import type { PermissionRequest as BrokerRequest } from '../../core/agent/permissionBroker';
import { diffStat } from '../../core/agent/unifiedDiff';
import type { AgentEvent, PermissionDecision, ToolKind } from '../types';

/** The fields of an SDK `PermissionRequest` this policy reads. */
export interface SdkPermissionRequest {
  kind: string;
  toolCallId?: string;
  path?: string;
  resolvedPath?: string;
  fileName?: string;
  diff?: string;
  newFileContents?: string;
  fileEdits?: { before?: { path: string; content: string }; after?: { path: string; content: string } }[];
  fullCommandText?: string;
  possiblePaths?: string[];
  warning?: string;
  url?: string;
  serverName?: string;
  toolName?: string;
  toolTitle?: string;
  intention?: string;
  canOfferSessionApproval?: boolean;
  managedApprovalRequired?: boolean;
  requestSandboxBypass?: boolean;
  requestSandboxBypassReason?: string;
}

export type SdkPermissionResult = { kind: 'approve-once' } | { kind: 'reject'; feedback: string };

/** One file of an approved write, as the SDK planned it. */
export interface ProposedFile {
  /** Absolute path. */
  path: string;
  /** Content before the write; undefined = the file is created. */
  before?: string;
  /** Content after; undefined = the file is deleted. */
  after?: string;
}

export interface PolicyDeps {
  readonly policy: PathPolicy;
  /** The session folder (relative SDK paths are resolved against it). */
  readonly cwd: string;
  /** Asks the user (PermissionBroker.request). */
  ask(r: BrokerRequest): Promise<PermissionDecision>;
  /** Reports a decision taken by rule (no prompt). */
  emit(e: AgentEvent): void;
  /** A fresh request id for a rule decision. */
  nextId(): string;
}

export interface PolicyOutcome {
  result: SdkPermissionResult;
  /** An approved write: its files with before/after content. */
  proposed?: ProposedFile[];
}

export const DENIED_FEEDBACK = 'The user denied this request in AgentDesk. Do not retry it; ask or try another way.';
export const UNSUPPORTED_FEEDBACK =
  'AgentDesk does not allow this kind of request (memory, hooks, extensions and workflows are turned off).';
export const MANAGED_FLAG = 'your organization requires approving this request';

const PROMPTED = new Set(['read', 'write', 'shell', 'url', 'mcp', 'custom-tool']);

export async function decidePermission(req: SdkPermissionRequest, d: PolicyDeps): Promise<PolicyOutcome> {
  const kind = toolKind(req.kind);
  const abs = (p: string) => path.resolve(d.cwd, p);
  const path0 = req.resolvedPath ?? req.path ?? req.fileName;
  const target = path0 ? abs(path0) : undefined;
  const command = req.fullCommandText;
  const title = titleFor(req, target);
  const managed = req.managedApprovalRequired === true;

  if (req.kind === 'read' && target && !managed) {
    const decision = await d.policy.resolve(target, 'read');
    if (decision.ok) {
      d.emit({
        type: 'permissionResolved',
        requestId: d.nextId(),
        decision: 'allow',
        by: 'rule',
        kind,
        title,
        path: target,
      });
      return { result: { kind: 'approve-once' } };
    }
  }
  if (!PROMPTED.has(req.kind)) {
    d.emit({
      type: 'permissionResolved',
      requestId: d.nextId(),
      decision: 'deny',
      by: 'rule',
      kind,
      title,
      ...(target ? { path: target } : {}),
    });
    return { result: { kind: 'reject', feedback: UNSUPPORTED_FEEDBACK } };
  }

  const proposed = req.kind === 'write' ? proposedFiles(req, target, abs) : undefined;
  const paths = [
    ...(proposed ?? []).map((f) => f.path),
    ...(req.kind === 'shell' ? (req.possiblePaths ?? []).map(abs) : []),
  ].filter((p) => p !== target);
  const content = proposed
    ?.map((f) => f.after)
    .filter((t): t is string => t !== undefined)
    .join('\n');
  const detail = detailFor(req, target, d);
  const decision = await d.ask({
    kind,
    tool: req.kind,
    title,
    ...(req.toolCallId ? { callId: req.toolCallId } : {}),
    ...(detail ? { detail } : {}),
    ...(target ? { path: target } : {}),
    ...(command ? { command } : {}),
    ...(req.diff ? { diff: req.diff } : {}),
    ...(content ? { content } : {}),
    ...(paths.length ? { paths } : {}),
    ...(managed ? { flag: MANAGED_FLAG } : {}),
    ...(req.canOfferSessionApproval === false ? { canAlwaysAllow: false } : {}),
  });
  if (decision === 'deny') return { result: { kind: 'reject', feedback: DENIED_FEEDBACK } };
  return { result: { kind: 'approve-once' }, ...(proposed?.length ? { proposed } : {}) };
}

/** The files of a write request: `fileEdits` when the SDK sent them, else the one file (new-file contents). */
function proposedFiles(
  req: SdkPermissionRequest,
  target: string | undefined,
  abs: (p: string) => string,
): ProposedFile[] {
  if (req.fileEdits?.length) {
    return req.fileEdits.flatMap((e) => {
      const p = e.after?.path ?? e.before?.path;
      if (!p) return [];
      return [
        {
          path: abs(p),
          ...(e.before ? { before: e.before.content } : {}),
          ...(e.after ? { after: e.after.content } : {}),
        },
      ];
    });
  }
  if (target && req.newFileContents !== undefined) return [{ path: target, after: req.newFileContents }];
  return [];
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

function titleFor(req: SdkPermissionRequest, target: string | undefined): string {
  switch (req.kind) {
    case 'read':
      return `Read ${target ?? 'a file'}`;
    case 'write':
      return `Edit ${target ?? 'a file'}`;
    case 'shell':
      return `Run ${req.fullCommandText ?? 'a shell command'}`;
    case 'url':
      return `Fetch ${req.url ?? 'a URL'}`;
    case 'mcp':
      return `Use ${req.serverName ? `${req.serverName}/` : ''}${req.toolTitle || req.toolName || 'an MCP tool'}`;
    default:
      return req.toolName ? `Use ${req.toolName}` : `Use a ${req.kind} tool`;
  }
}

function detailFor(req: SdkPermissionRequest, target: string | undefined, d: PolicyDeps): string | undefined {
  const parts: string[] = [];
  const intention = req.intention?.trim();
  if (intention) parts.push(intention);
  if (req.kind === 'write' && req.diff) {
    const s = diffStat(req.diff);
    parts.push(`+${s.added} −${s.removed} lines`);
  }
  if (req.kind === 'write' && target && !isInside(target, d.cwd)) parts.push('outside the session folder');
  if (req.warning?.trim()) parts.push(req.warning.trim());
  if (req.requestSandboxBypass) {
    parts.push(
      `runs outside the sandbox${req.requestSandboxBypassReason ? `: ${req.requestSandboxBypassReason}` : ''}`,
    );
  }
  return parts.length ? parts.join(' · ') : undefined;
}

function isInside(p: string, root: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
