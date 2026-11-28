// Vault safety (S-24): the chat module for build prompt section 8's second
// line of defence. No vscode import (trash and git are injected).
//
// - Permission prompts: a flagger on the session's PermissionBroker
//   (`AgentSession.permissions`) flags a write into the vault, a shell
//   command naming a vault path, and content that matches a vault context
//   file (vaultLeakDetector.ts); S-36: also a request whose further `paths`
//   (multi-file edits, the paths an SDK found in a shell command) are in the
//   vault. The broker shows the reason in red and
//   never lets "Always" approve a flagged request. The content check awaits
//   the background fingerprint refresh (vaultFingerprints.ts).
// - Per-turn git check (turnChanges.ts): before each message goes to the
//   session (`beforeSend`) the repo's dirty files are recorded; at turn end
//   (done / error) every file new or changed during the turn — except those
//   the agent reported with an applied `fileEdit` that carried its
//   before-content (S-36) — is added to files
//   touched with a `git HEAD` baseline (source `git`; untracked = new), and
//   one whose content matches a vault context file gets a red "vault
//   content copied to <path>" notice with Delete File (to the trash) and
//   Keep. Without a repo around `cwd` the check is skipped.
// - The notices live in memory for the panel (re-posted on webview reload);
//   they are not written to the transcript.

import type { GitExec } from '../../core/git/gitExec';
import {
  changesSince,
  headText,
  nodeTurnFs,
  snapshotTurn,
  type TurnFs,
  type TurnSnapshot,
} from '../../core/git/turnChanges';
import { MAX_FINGERPRINT_BYTES, type VaultFingerprints } from '../../core/safety/vaultFingerprints';
import { checkContent, checkWrite, flagReason, isInVault } from '../../core/safety/vaultLeakDetector';
import type { BaselineInput, BaselineSource } from '../../core/session/snapshotStore';
import { NEW_FILE } from '../../core/session/snapshotStore';
import { pathKey } from '../../core/vault/sessionRepo';
import type { AgentEvent, AgentSession, Disposable } from '../../providers/types';
import type { HostToWebview, VaultCopyView } from '../../shared/protocol/chat';
import type { PermissionRequest } from '../../core/agent/permissionBroker';
import type { ChatModule, ModuleMessage } from './chatController';

export interface VaultSafetyDeps {
  readonly session: Pick<AgentSession, 'permissions'>;
  /** The session's working folder; undefined skips the git check. */
  readonly cwd: string | undefined;
  vaultRoot(): string;
  /** `context/` folders to fingerprint: the session's item first, then all others. */
  contextDirs(): readonly string[];
  readonly fingerprints: VaultFingerprints;
  readonly filesTouched: {
    record(file: string, created: boolean, before: BaselineInput | undefined, source: BaselineSource): void;
  };
  readonly view: { post(msg: HostToWebview): void };
  readonly git: GitExec;
  /** Moves a file to the OS trash. */
  trash(file: string): Promise<void>;
  readonly log: { error(message: string, ...args: unknown[]): void };
  readonly fs?: TurnFs;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
}

interface Notice extends VaultCopyView {
  readonly file: string;
}

export class VaultSafetyModule implements ChatModule {
  private readonly flagger: Disposable | undefined;
  private readonly fs: TurnFs;
  private snapshot: Promise<TurnSnapshot | undefined> | undefined;
  /** Path keys the agent reported with an applied fileEdit this turn. */
  private readonly reported = new Set<string>();
  private readonly notices = new Map<string, Notice>();
  private nextId = 0;
  /** The latest turn-end check (tests await it). */
  checked: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly d: VaultSafetyDeps) {
    this.fs = d.fs ?? nodeTurnFs;
    this.flagger = d.session.permissions?.addFlagger((r) => this.flag(r));
    this.refreshFingerprints();
  }

  /** The flag of one permission request (sync for path / command, async for content). */
  flag(r: Readonly<PermissionRequest>): string | undefined | Promise<string | undefined> {
    const o = { vaultRoot: this.d.vaultRoot(), platform: this.d.platform, home: this.d.home };
    const quick =
      flagReason(checkWrite({ path: r.path, command: r.command }, o)) ?? this.pathsFlag(r, o.vaultRoot, o.platform);
    if (quick || r.content === undefined) return quick;
    const content = r.content;
    return this.d.fingerprints.current().then((index) => flagReason(checkWrite({ content }, { ...o, index })));
  }

  /**
   * S-36: the request's further paths (multi-file edits; the paths an SDK
   * found in a shell command): a vault path flags it.
   */
  private pathsFlag(
    r: Readonly<PermissionRequest>,
    vaultRoot: string,
    platform: NodeJS.Platform | undefined,
  ): string | undefined {
    const hit = r.paths?.some((p) => isInVault(p, vaultRoot, platform));
    if (!hit) return undefined;
    return r.kind === 'shell' ? 'names a vault path' : 'writes into the vault';
  }

  beforeSend(): Promise<void> | undefined {
    this.reported.clear();
    this.refreshFingerprints();
    const cwd = this.d.cwd;
    if (!cwd) return undefined;
    const snap = snapshotTurn(cwd, { git: this.d.git, fs: this.fs }).catch((err: unknown) => {
      this.d.log.error(`Vault check: git status before the turn failed in ${cwd}`, err);
      return undefined;
    });
    this.snapshot = snap;
    return snap.then(() => undefined);
  }

  onEvent(e: AgentEvent): void {
    // S-36: an edit reported only afterwards (no before-content, e.g. a
    // Copilot SDK write it approved itself) stays in the git check, so its
    // content is still checked for vault copies; files touched dedupes it.
    if (e.type === 'fileEdit' && e.phase === 'applied') {
      if (e.before !== undefined || e.op === 'create') this.reported.add(pathKey(e.path));
    } else if (e.type === 'done' || e.type === 'error') {
      const snap = this.snapshot;
      this.snapshot = undefined;
      if (snap) this.checked = this.checkTurn(snap);
    }
  }

  onReady(): void {
    for (const n of this.notices.values()) this.post(n);
  }

  onWebviewMessage(msg: ModuleMessage): void {
    if (msg.type !== 'vaultCopyAction') return;
    const n = this.notices.get(msg.id);
    if (!n || n.state !== 'pending') return;
    if (msg.action === 'keep') return this.update(n, 'kept');
    this.d.trash(n.file).then(
      () => this.update(n, 'deleted'),
      (err: unknown) => {
        this.d.log.error(`Vault check: deleting ${n.file} failed`, err);
        this.update(n, 'deleteFailed');
      },
    );
  }

  dispose(): void {
    this.disposed = true;
    this.flagger?.dispose();
  }

  private refreshFingerprints(): void {
    let dirs: readonly string[];
    try {
      dirs = this.d.contextDirs();
    } catch (err) {
      this.d.log.error('Vault check: the context folders could not be listed', err);
      return;
    }
    this.d.fingerprints.refresh(dirs).catch((err: unknown) => {
      this.d.log.error('Vault check: fingerprinting the context files failed', err);
    });
  }

  private async checkTurn(snap: Promise<TurnSnapshot | undefined>): Promise<void> {
    try {
      const before = await snap;
      if (!before || this.disposed) return;
      const changes = await changesSince(before, { git: this.d.git, fs: this.fs });
      const reported = new Set(this.reported);
      for (const c of changes) {
        if (this.disposed) return;
        if (reported.has(pathKey(c.path))) continue;
        const head = c.kind === 'new' ? undefined : await headText(before.repo, c.relative, this.d.git);
        const baseline: BaselineInput = head === undefined ? NEW_FILE : { text: head };
        this.d.filesTouched.record(c.path, baseline === NEW_FILE && c.kind !== 'deleted', baseline, 'git');
        if (c.kind === 'deleted') continue;
        const reason = await this.leakOf(c.path);
        if (reason) this.addNotice(c.path, c.relative, reason);
      }
    } catch (err) {
      this.d.log.error('Vault check after the turn failed', err);
    }
  }

  private async leakOf(file: string): Promise<string | undefined> {
    const st = await this.fs.stat(file);
    if (!st || st.size > MAX_FINGERPRINT_BYTES) return undefined;
    const buf = await this.fs.readFile(file);
    if (buf.subarray(0, 8 * 1024).includes(0)) return undefined;
    return checkContent(buf.toString('utf8'), await this.d.fingerprints.current())?.reason;
  }

  private addNotice(file: string, relative: string, reason: string): void {
    const label = (this.d.platform ?? process.platform) === 'win32' ? relative.replace(/\//g, '\\') : relative;
    const n: Notice = { id: `vault:${++this.nextId}`, path: label, reason, state: 'pending', file };
    this.notices.set(n.id, n);
    this.post(n);
  }

  private update(n: Notice, state: VaultCopyView['state']): void {
    const next = { ...n, state };
    this.notices.set(n.id, next);
    this.post(next);
  }

  private post(n: Notice): void {
    if (this.disposed) return;
    const { file: _file, ...notice } = n;
    void _file;
    this.d.view.post({ type: 'vaultCopy', notice });
  }
}
