// Branch changes from the built-in `vscode.git` extension (S-29).
//
// Uses the extension's public API (version 1) through the minimal local
// interface below, not the full git.d.ts. Tracks HEAD's branch per
// repository and fires only when it actually changes; a repository's first
// known branch counts as a change, so the caller compares it with what it
// saw before the reload. A HEAD without a branch name (state not loaded
// yet, or detached) fires only after a branch was seen, so a checkout back
// to the same branch fires again. Each repository of a multi-root workspace
// is tracked on its own. Git extension missing, disabled or failing:
// `start` logs once and the watcher stays off.

import * as vscode from 'vscode';

/** The parts of the `vscode.git` API version 1 that AgentDesk uses. */
interface GitExtensionExports {
  readonly enabled?: boolean;
  getAPI(version: 1): GitApi;
}
interface GitApi {
  readonly repositories: readonly GitRepository[];
  readonly onDidOpenRepository: vscode.Event<GitRepository>;
  readonly onDidCloseRepository: vscode.Event<GitRepository>;
}
interface GitRepository {
  readonly rootUri: vscode.Uri;
  readonly state: {
    readonly HEAD: { readonly name?: string } | undefined;
    readonly onDidChange: vscode.Event<void>;
  };
}

export interface BranchChange {
  /** Repository root (file system path). */
  readonly repoPath: string;
  /** Checked-out branch; undefined when HEAD is detached. */
  readonly branch: string | undefined;
}

export class GitExtensionWatcher implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<BranchChange>();
  /** Fires when a repository's branch changed (see the file comment). */
  readonly onDidChangeBranch = this.emitter.event;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly repos = new Map<string, { last: string | undefined; sub: vscode.Disposable }>();
  private disposed = false;

  constructor(private readonly log: vscode.LogOutputChannel) {}

  /** Connects to the git extension; resolves false (logged once) when it is not available. */
  async start(): Promise<boolean> {
    let api: GitApi;
    try {
      const ext = vscode.extensions.getExtension<GitExtensionExports>('vscode.git');
      if (!ext) return this.off('the built-in git extension is not installed or disabled');
      const exports = ext.isActive ? ext.exports : await ext.activate();
      if (!exports || exports.enabled === false) return this.off('git is disabled (git.enabled)');
      api = exports.getAPI(1);
    } catch (err) {
      return this.off(`the git extension failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (this.disposed) return false;
    this.disposables.push(
      api.onDidOpenRepository((r) => this.track(r)),
      api.onDidCloseRepository((r) => this.untrack(r)),
    );
    for (const r of api.repositories) this.track(r);
    return true;
  }

  private off(why: string): false {
    this.log.info(`Branch detection is off: ${why}.`);
    return false;
  }

  private track(repo: GitRepository): void {
    const root = repo.rootUri.fsPath;
    if (this.repos.has(root)) return;
    const entry = { last: undefined as string | undefined, sub: repo.state.onDidChange(() => this.check(repo)) };
    this.repos.set(root, entry);
    this.check(repo);
  }

  private untrack(repo: GitRepository): void {
    const root = repo.rootUri.fsPath;
    this.repos.get(root)?.sub.dispose();
    this.repos.delete(root);
  }

  private check(repo: GitRepository): void {
    const entry = this.repos.get(repo.rootUri.fsPath);
    if (!entry) return;
    const branch = repo.state.HEAD?.name || undefined;
    if (branch === entry.last) return;
    entry.last = branch;
    this.emitter.fire({ repoPath: repo.rootUri.fsPath, branch });
  }

  dispose(): void {
    this.disposed = true;
    for (const { sub } of this.repos.values()) sub.dispose();
    this.repos.clear();
    for (const d of this.disposables) d.dispose();
    this.emitter.dispose();
  }
}
