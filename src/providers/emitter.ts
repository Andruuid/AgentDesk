// Minimal event emitter for providers (no vscode import).

import type { Disposable, EventSource } from './types';

export class Emitter<T> implements Disposable {
  private listeners = new Set<(e: T) => void>();

  readonly event: EventSource<T> = (listener) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };

  fire(e: T): void {
    for (const listener of [...this.listeners]) listener(e);
  }

  dispose(): void {
    this.listeners.clear();
  }
}
