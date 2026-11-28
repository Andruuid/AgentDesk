// In-process write lock for the vault. No vscode import.
//
// Every vault write (S-03's vaultWriter and later) calls
// `writeLock.assertWritable()` first. The git-guard (S-02) sets the state;
// the UI reads `state` / `onDidChange` to show why writes are refused.
// Starts locked ("checking") so nothing is written before the first check.
// Not to be confused with the cross-window file lock (sharedLock, S-03).

export type WriteLockCode = 'checking' | 'inside-work-tree' | 'under-project-repo' | 'git-not-found' | 'git-error';

export type WriteLockState =
  { readonly locked: false } | { readonly locked: true; readonly code: WriteLockCode; readonly reason: string };

export class VaultLockedError extends Error {
  constructor(readonly state: Extract<WriteLockState, { locked: true }>) {
    super(`Vault is write-locked: ${state.reason}`);
    this.name = 'VaultLockedError';
  }
}

export interface Unsubscribe {
  dispose(): void;
}

export class WriteLock {
  private current: WriteLockState = {
    locked: true,
    code: 'checking',
    reason: 'Checking that the vault is outside any git repository…',
  };
  private readonly listeners = new Set<(state: WriteLockState) => void>();

  get state(): WriteLockState {
    return this.current;
  }

  get isWritable(): boolean {
    return !this.current.locked;
  }

  /** Throws VaultLockedError unless writes are allowed. Call before every vault write. */
  assertWritable(): void {
    if (this.current.locked) throw new VaultLockedError(this.current);
  }

  lock(code: WriteLockCode, reason: string): void {
    this.set({ locked: true, code, reason });
  }

  unlock(): void {
    this.set({ locked: false });
  }

  onDidChange(listener: (state: WriteLockState) => void): Unsubscribe {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private set(next: WriteLockState): void {
    const prev = this.current;
    this.current = next;
    if (sameState(prev, next)) return;
    for (const l of [...this.listeners]) l(next);
  }
}

function sameState(a: WriteLockState, b: WriteLockState): boolean {
  if (!a.locked || !b.locked) return a.locked === b.locked;
  return a.code === b.code && a.reason === b.reason;
}
