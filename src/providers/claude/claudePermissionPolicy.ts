// Claude Code `canUseTool` -> AgentDesk prompts (S-38; S-37 had a read-only
// rule). The input shapes are the `@anthropic-ai/claude-agent-sdk` 0.3.332
// tool inputs (sdk-tools.d.ts: FileEditInput, FileWriteInput, BashInput...).
// Mirrors the Copilot SDK policy (copilotSdk/permissionPolicy.ts):
//
// - Tools are classified by kind, never by exact name (the shell tool is
//   `Bash` or `PowerShell` on the same machine, S-00 finding 5):
//   Edit / Write / MultiEdit / NotebookEdit = edit, Bash / PowerShell / ... =
//   shell, Read = read, Glob / Grep = search, WebFetch / WebSearch = web,
//   `mcp__*` = mcp, anything else = other.
// - Reads and searches inside the session folder or the context folders:
//   allowed by rule (`permissionResolved { by: 'rule' }`). The CLI itself
//   allows most of them without asking (cwd and `additionalDirectories`).
//   Any other read asks.
// - Everything else: an inline prompt through the session's PermissionBroker
//   (Approve / Deny / Always). Edits carry a diff built from the file on disk
//   and the tool input, the proposed content (vault-content flagger) and the
//   target path; shell commands carry their text (vault-path flagger) and the
//   CLI's `blockedPath` as further `paths`. Flagged requests are never
//   approved by a rule.
// - "Always" stays AgentDesk's session rule per kind: Claude is answered
//   `allow` for this one call and never given `updatedPermissions`, so it
//   asks again next time and every request passes the flaggers. Nothing is
//   written as a permanent Claude rule.
// - An approved edit returns its pre-edit snapshot (`proposed`): the file as
//   it was when the user approved, so files touched has a baseline (source
//   `edit`) before the write happens.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { PathPolicy } from '../../core/agent/pathPolicy';
import type { PermissionRequest as BrokerRequest } from '../../core/agent/permissionBroker';
import { diffStat, unifiedDiff } from '../../core/agent/unifiedDiff';
import type { AgentEvent, PermissionDecision, ToolKind } from '../types';

/** What `canUseTool` gets (the fields the policy reads). */
export interface ClaudeToolRequest {
  toolName: string;
  input: Record<string, unknown>;
  toolUseID?: string;
  blockedPath?: string;
  decisionReason?: string;
  /** The CLI says no "don't ask again" may be offered. */
  suppressAlwaysAllowRule?: boolean;
}

/** `PermissionResult` of the SDK, as far as AgentDesk answers it. */
export type ClaudePermissionResult =
  { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string };

/** The file of an approved edit, as it was when the user approved. */
export interface ClaudeProposedFile {
  /** Absolute path. */
  path: string;
  /** Content before the edit; undefined = the file does not exist yet. */
  before?: string;
  /** Planned content after the edit, when it could be computed. */
  after?: string;
}

export interface ClaudePolicyDeps {
  readonly policy: PathPolicy;
  /** The session folder (relative paths are resolved against it). */
  readonly cwd: string;
  /** Asks the user (PermissionBroker.request). */
  ask(r: BrokerRequest): Promise<PermissionDecision>;
  /** Reports a decision taken by rule (no prompt). */
  emit(e: AgentEvent): void;
  /** A fresh request id for a rule decision. */
  nextId(): string;
  /** Reads a text file; undefined when it does not exist (tests pass a fake). */
  readText?(file: string): Promise<string | undefined>;
}

export interface ClaudePolicyOutcome {
  result: ClaudePermissionResult;
  /** An approved edit: the file's pre-edit snapshot. */
  proposed?: ClaudeProposedFile;
}

export const DENIED_MESSAGE = 'The user denied this request in AgentDesk. Do not retry it; ask or try another way.';

const KINDS: Record<string, ToolKind> = {
  Read: 'read',
  NotebookRead: 'read',
  LS: 'read',
  Glob: 'search',
  Grep: 'search',
  Edit: 'edit',
  Write: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Bash: 'shell',
  PowerShell: 'shell',
  BashOutput: 'shell',
  KillShell: 'shell',
  KillBash: 'shell',
  WebFetch: 'web',
  WebSearch: 'web',
};

/** The kind of a Claude Code tool (by name table, then by shape of the name). */
export function claudeToolKind(name: string): ToolKind {
  if (name.startsWith('mcp__')) return 'mcp';
  const known = KINDS[name];
  if (known) return known;
  if (/^(bash|powershell|pwsh|shell|cmd)/i.test(name)) return 'shell';
  return 'other';
}

export async function decideClaudeTool(req: ClaudeToolRequest, d: ClaudePolicyDeps): Promise<ClaudePolicyOutcome> {
  const { toolName, input } = req;
  const kind = claudeToolKind(toolName);
  const abs = (p: string) => path.resolve(d.cwd, p);
  const raw = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
  const target = raw ? abs(raw) : undefined;
  const allow: ClaudePermissionResult = { behavior: 'allow', updatedInput: input };
  const deny: ClaudePermissionResult = { behavior: 'deny', message: DENIED_MESSAGE };
  const blocked = req.blockedPath ? [abs(req.blockedPath)] : [];
  const common = {
    tool: toolName,
    ...(req.toolUseID ? { callId: req.toolUseID } : {}),
    ...(req.suppressAlwaysAllowRule ? { canAlwaysAllow: false } : {}),
  };

  if (kind === 'read' || kind === 'search') {
    const where = target ?? d.cwd;
    const title = titleFor(toolName, kind, input, target);
    const decision = await d.policy.resolve(where, 'read');
    if (decision.ok) {
      d.emit({
        type: 'permissionResolved',
        requestId: d.nextId(),
        decision: 'allow',
        by: 'rule',
        kind,
        title,
        path: where,
      });
      return { result: allow };
    }
    const answer = await d.ask({
      ...common,
      kind,
      title,
      path: where,
      ...detail(req.decisionReason, decision.ok ? undefined : decision.reason),
      ...(blocked.length ? { paths: blocked } : {}),
    });
    return { result: answer === 'deny' ? deny : allow };
  }

  if (kind === 'edit') {
    const read = d.readText ?? readText;
    const before = target ? await read(target).catch(() => undefined) : undefined;
    const after = target ? plannedContent(toolName, input, before) : undefined;
    const rel = target ? path.relative(d.cwd, target) : undefined;
    const diff = after !== undefined ? unifiedDiff(before, after, { path: rel }) : undefined;
    const content = after ?? str(input.content) ?? str(input.new_string) ?? str(input.new_source);
    const notes: string[] = [];
    if (diff) {
      const s = diffStat(diff);
      notes.push(`+${s.added} −${s.removed} lines`);
    }
    if (target && !isInside(target, d.cwd)) notes.push('outside the session folder');
    if (req.decisionReason?.trim()) notes.push(req.decisionReason.trim());
    const answer = await d.ask({
      ...common,
      kind,
      title: `${before === undefined && toolName === 'Write' ? 'Create' : 'Edit'} ${target ?? 'a file'}`,
      ...(notes.length ? { detail: notes.join(' · ') } : {}),
      ...(target ? { path: target } : {}),
      ...(diff ? { diff } : {}),
      ...(content !== undefined ? { content } : {}),
      ...(blocked.length ? { paths: blocked.filter((p) => p !== target) } : {}),
    });
    if (answer === 'deny') return { result: deny };
    return {
      result: allow,
      ...(target
        ? {
            proposed: {
              path: target,
              ...(before !== undefined ? { before } : {}),
              ...(after !== undefined ? { after } : {}),
            },
          }
        : {}),
    };
  }

  const command = kind === 'shell' ? str(input.command) : undefined;
  const answer = await d.ask({
    ...common,
    kind,
    title: titleFor(toolName, kind, input, target),
    ...detail(str(input.description), req.decisionReason),
    ...(command ? { command } : {}),
    ...(target && kind !== 'shell' ? { path: target } : {}),
    ...(blocked.length ? { paths: blocked } : {}),
  });
  return { result: answer === 'deny' ? deny : allow };
}

/** The content after an Edit / Write / MultiEdit; undefined when it can't be computed (e.g. a notebook). */
export function plannedContent(
  toolName: string,
  input: Record<string, unknown>,
  before: string | undefined,
): string | undefined {
  if (toolName === 'Write') return str(input.content);
  if (toolName === 'Edit') return applyEdit(before, input);
  if (toolName === 'MultiEdit' && Array.isArray(input.edits)) {
    let text = before;
    for (const e of input.edits as Record<string, unknown>[]) {
      text = applyEdit(text, e);
      if (text === undefined) return undefined;
    }
    return text;
  }
  return undefined;
}

function applyEdit(before: string | undefined, e: Record<string, unknown>): string | undefined {
  const oldS = str(e.old_string);
  const newS = str(e.new_string);
  if (oldS === undefined || newS === undefined) return undefined;
  // An empty old_string on a missing file creates it.
  if (before === undefined) return oldS === '' ? newS : undefined;
  if (oldS === '' || !before.includes(oldS)) return undefined;
  return e.replace_all === true ? before.split(oldS).join(newS) : before.replace(oldS, () => newS);
}

/** A one-line title for a tool call or its prompt. */
export function titleFor(
  toolName: string,
  kind: ToolKind,
  input: Record<string, unknown>,
  target: string | undefined,
): string {
  switch (kind) {
    case 'read':
      return `Read ${target ?? 'a file'}`;
    case 'search': {
      const pattern = str(input.pattern);
      return `${toolName} ${pattern ?? ''}${target ? ` in ${target}` : ''}`.trim();
    }
    case 'edit':
      return `Edit ${target ?? 'a file'}`;
    case 'shell':
      return `Run ${str(input.command) ?? 'a shell command'}`;
    case 'web':
      return str(input.url) ? `Fetch ${str(input.url)}` : `Search the web for "${str(input.query) ?? ''}"`;
    case 'mcp': {
      const [, server, tool] = toolName.split('__');
      return `Use ${server ? `${server}/` : ''}${tool || toolName}`;
    }
    default:
      return `Use ${toolName}`;
  }
}

function detail(...parts: (string | undefined)[]): { detail?: string } {
  const text = parts
    .map((p) => p?.trim())
    .filter(Boolean)
    .join(' · ');
  return text ? { detail: text } : {};
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

function isInside(p: string, root: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}
