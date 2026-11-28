// Live session status as consumers read it (S-11). No vscode import.
//
// Transient status (`running`, `needs-input`) is never written to the vault
// (performance rule 6); S-21 publishes it per live session from every window
// and implements LiveStatusSource on its status bus. Until then the relay has
// no source and every session reads as idle (undefined), so the board shows
// no dots.
//
// Consumers (board, later tree/Today) hold the relay from
// `FeatureContext.liveStatus`, read `statusOf(sessionId)` while building their
// model and re-render on `onDidChange`. S-21 calls `ctx.liveStatus.provide(bus)`
// from its feature's activate, in any feature order: the relay fires
// onDidChange when the source is swapped.

/** Status of a session that is live somewhere. Anything else (idle, done, error, not live) is undefined. */
export type LiveStatus = 'running' | 'needs-input';

export interface LiveStatusDisposable {
  dispose(): void;
}

export interface LiveStatusSource {
  /** Live status of the session with front-matter `id` (SessionEntry.id); undefined when idle or not live. */
  statusOf(sessionId: string): LiveStatus | undefined;
  /** Fires after the status of one or more sessions changed. */
  onDidChange(listener: () => void): LiveStatusDisposable;
}

/** A source with no live sessions. */
export const NO_LIVE_STATUS: LiveStatusSource = {
  statusOf: () => undefined,
  onDidChange: () => ({ dispose: () => undefined }),
};

/** Forwards to whatever source was provided last; idle for everything until then. */
export class LiveStatusRelay implements LiveStatusSource {
  private source: LiveStatusSource = NO_LIVE_STATUS;
  private sourceListener: LiveStatusDisposable | undefined;
  private readonly listeners = new Set<() => void>();

  statusOf(sessionId: string): LiveStatus | undefined {
    return this.source.statusOf(sessionId);
  }

  onDidChange(listener: () => void): LiveStatusDisposable {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Makes `source` the live status (S-21). Disposing the result goes back to idle-for-everything. */
  provide(source: LiveStatusSource): LiveStatusDisposable {
    this.setSource(source);
    return { dispose: () => this.source === source && this.setSource(NO_LIVE_STATUS) };
  }

  dispose(): void {
    this.sourceListener?.dispose();
    this.listeners.clear();
  }

  private setSource(source: LiveStatusSource): void {
    this.sourceListener?.dispose();
    this.source = source;
    this.sourceListener = source.onDidChange(() => this.fire());
    this.fire();
  }

  private fire(): void {
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch {
        // A failing consumer must not stop the others.
      }
    }
  }
}
