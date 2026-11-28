// Permission broker (S-22). Pure and provider-agnostic: the vscode.lm tool
// loop uses it now; the Copilot SDK (`onPermissionRequest`, S-36) and
// Claude (`canUseTool`, S-38) providers await `request()` from their SDK
// callbacks the same way.
//
// - `request()` emits a `permission` event and returns a promise that
//   resolves when `respond(requestId, decision)` is called (the session's
//   `AgentSession.respond`).
// - "Always for this session" (`allowAlways`) adds a rule **per tool kind**
//   (`edit`, `shell`, …, see `ToolKind`), not per tool name: SDK tool names
//   are not stable (`Bash` / `PowerShell` / `powershell`, see
//   docs/provider-events.md finding 5), and "allow edits for this session"
//   is what both SDKs offer. A later request of that kind resolves at once
//   with `permissionResolved { by: 'rule' }` and no `permission` event (so
//   the session never flips to `needs-input`).
// - Flagged requests (S-24 hook, `addFlagger`): a flagger returns a reason
//   (e.g. "writes into the vault"); the request then carries `flag`, gets
//   `canAlwaysAllow: false`, is never approved by a rule, and an
//   `allowAlways` answer counts as a one-time `allow` (no rule is added).
//   S-24: a flagger may answer asynchronously (the vault fingerprints are
//   built in the background); the request is then emitted once every
//   flagger answered. All-synchronous flaggers keep `request()` synchronous
//   up to the emit. A flagger that throws or rejects flags the request
//   ("could not be checked"), so a failing check never auto-approves.
// - Mode rules (`setModeRules`, the chat's mode picker, providers/modes.ts):
//   kinds the current mode pre-approves (edit for "Edit automatically",
//   every kind for "Bypass permissions"). They act like "Always" rules
//   (`by: 'rule'`) but are replaced on every mode change and are not
//   reported in `alwaysAllowed`. Flagged requests still ask in every mode.
// - `cancelPending()` (Stop) and `dispose()` (panel closed) resolve every
//   pending request as `deny`; after dispose every request is denied at once.

import type { AgentEvent, AgentMode, Disposable, PermissionDecision, ToolKind } from '../../providers/types';

export interface PermissionRequest {
  kind: ToolKind;
  /** The provider's tool name (shown, not used for rules). */
  tool: string;
  title: string;
  callId?: string;
  detail?: string;
  path?: string;
  command?: string;
  diff?: string;
  /** Whether "Always" may be offered (an SDK may say no). Default true. */
  canAlwaysAllow?: boolean;
  /** Proposed content, for flaggers that compare it with vault files (S-24). Not emitted. */
  content?: string;
  /**
   * S-36: further absolute paths the request touches (every file of a
   * multi-file edit, the paths a shell command may read or write), for
   * flaggers. Not emitted.
   */
  paths?: readonly string[];
  /**
   * S-36: a flag set by the provider itself (e.g. the SDK's managed policy
   * requires a human answer); treated like a flagger's reason.
   */
  flag?: string;
}

/** S-24: returns why a request must be approved individually, or undefined. May be async. */
export type PermissionFlagger = (
  request: Readonly<PermissionRequest>,
) => string | undefined | PromiseLike<string | undefined>;

const CHECK_FAILED = 'could not be checked for vault content';

export interface PermissionBrokerOptions {
  emit(e: AgentEvent): void;
  /** Request id prefix (the session id), so ids are unique across sessions. */
  idPrefix?: string;
}

interface Pending {
  kind: ToolKind;
  flagged: boolean;
  resolve(decision: PermissionDecision): void;
}

export class PermissionBroker implements Disposable {
  private readonly pending = new Map<string, Pending>();
  private readonly alwaysKinds = new Set<ToolKind>();
  private modeKinds: ReadonlySet<ToolKind> = new Set();
  private mode: AgentMode | undefined;
  private readonly flaggers = new Set<PermissionFlagger>();
  private next = 0;
  private disposed = false;

  constructor(private readonly o: PermissionBrokerOptions) {}

  /** Ids of requests waiting for an answer, oldest first. */
  get pendingIds(): string[] {
    return [...this.pending.keys()];
  }

  /** Tool kinds approved with "Always" in this session. */
  get alwaysAllowed(): ReadonlySet<ToolKind> {
    return this.alwaysKinds;
  }

  /**
   * The mode's pre-approved kinds (replaces the previous mode's); `[]` = ask
   * as usual. `mode` is reported on the rule's `permissionResolved`.
   */
  setModeRules(kinds: readonly ToolKind[], mode?: AgentMode): void {
    this.modeKinds = new Set(kinds);
    this.mode = kinds.length ? mode : undefined;
  }

  addFlagger(flagger: PermissionFlagger): Disposable {
    this.flaggers.add(flagger);
    return { dispose: () => this.flaggers.delete(flagger) };
  }

  /** Asks the user; resolves with `allow`, `allowAlways` or `deny`. */
  request(r: PermissionRequest): Promise<PermissionDecision> {
    if (this.disposed) return Promise.resolve('deny');
    const requestId = `${this.o.idPrefix ?? 'perm'}:p${++this.next}`;
    const flag = this.flagOf(r);
    if (typeof flag === 'string' || flag === undefined) return this.ask(requestId, r, flag);
    return flag.then((f) => (this.disposed ? 'deny' : this.ask(requestId, r, f)));
  }

  private ask(requestId: string, r: PermissionRequest, flag: string | undefined): Promise<PermissionDecision> {
    const always = this.alwaysKinds.has(r.kind);
    if (!flag && (always || this.modeKinds.has(r.kind))) {
      this.o.emit({
        type: 'permissionResolved',
        requestId,
        decision: 'allow',
        by: 'rule',
        kind: r.kind,
        title: r.title,
        ...(r.path ? { path: r.path } : {}),
        ...(r.command ? { command: r.command } : {}),
        ...(!always && this.mode ? { mode: this.mode } : {}),
      });
      return Promise.resolve('allow');
    }
    return new Promise<PermissionDecision>((resolve) => {
      this.pending.set(requestId, { kind: r.kind, flagged: !!flag, resolve });
      this.o.emit({
        type: 'permission',
        requestId,
        ...(r.callId ? { callId: r.callId } : {}),
        kind: r.kind,
        title: r.title,
        ...(r.detail ? { detail: r.detail } : {}),
        ...(r.path ? { path: r.path } : {}),
        ...(r.command ? { command: r.command } : {}),
        ...(r.diff ? { diff: r.diff } : {}),
        canAlwaysAllow: !flag && (r.canAlwaysAllow ?? true),
        ...(flag ? { flag } : {}),
      });
    });
  }

  /** Answers a pending request. Returns false for an unknown or already answered id. */
  respond(requestId: string, decision: PermissionDecision): boolean {
    const p = this.pending.get(requestId);
    if (!p) return false;
    this.pending.delete(requestId);
    const effective: PermissionDecision = decision === 'allowAlways' && p.flagged ? 'allow' : decision;
    if (effective === 'allowAlways') this.alwaysKinds.add(p.kind);
    this.o.emit({ type: 'permissionResolved', requestId, decision: effective, by: 'user' });
    p.resolve(effective);
    return true;
  }

  /** Denies every pending request (Stop). */
  cancelPending(): void {
    for (const id of [...this.pending.keys()]) this.respond(id, 'deny');
  }

  /** Panel closed: pending requests resolve as denied, later ones are denied at once. */
  dispose(): void {
    this.cancelPending();
    this.disposed = true;
    this.alwaysKinds.clear();
  }

  /** The first reason of the flaggers (in order); a promise when one of them is async. */
  private flagOf(r: PermissionRequest): string | undefined | Promise<string | undefined> {
    if (r.flag) return r.flag;
    const answers: (string | undefined | PromiseLike<string | undefined>)[] = [];
    for (const f of this.flaggers) {
      let a: string | undefined | PromiseLike<string | undefined>;
      try {
        a = f(r);
      } catch {
        a = CHECK_FAILED;
      }
      if (typeof a === 'string' && a) return answers.some(isThenable) ? first([...answers, a]) : a;
      answers.push(a);
    }
    return answers.some(isThenable) ? first(answers) : undefined;
  }
}

function isThenable(a: unknown): a is PromiseLike<unknown> {
  return !!a && typeof (a as PromiseLike<unknown>).then === 'function';
}

async function first(
  answers: readonly (string | undefined | PromiseLike<string | undefined>)[],
): Promise<string | undefined> {
  const settled = await Promise.all(
    answers.map((a) =>
      Promise.resolve(a).then(
        (x) => x,
        () => CHECK_FAILED,
      ),
    ),
  );
  return settled.find((x) => !!x);
}
