// Active work item service (S-09), on FeatureContext as `ctx.activeItem`.
//
// The id (`<projectSlug>/<folder>`) is stored per workspace in
// `workspaceState` — never in `.vscode/settings.json`. The entry itself is
// always read from the catalog, so renames and phase changes show up as
// soon as the catalog updates. A deleted or archived item keeps its id (a
// vault path change or a restore brings it back) but `get()` returns
// undefined, so consumers never default to it.
//
// Consumers: S-20 New Session defaults to `get()`; S-29 calls `set()` from
// the branch name; the status bar (features/statusBar.ts) renders it.

import * as vscode from 'vscode';
import type { CatalogReader } from '../core/vault/catalog';
import type { ItemEntry } from '../core/vault/itemRepo';

export const ACTIVE_ITEM_STATE_KEY = 'agentdesk.activeItemId';

export interface ActiveItemReader {
  /** Stored id, also when the item is currently missing or archived. */
  id(): string | undefined;
  /** The active item from the catalog; undefined when none, missing, archived or unreadable. */
  get(): ItemEntry | undefined;
  /**
   * Fires when the id changes, or the active item's entry or project changed
   * in the catalog (rename, phase, archive, delete). Payload is `get()`.
   */
  readonly onDidChange: vscode.Event<ItemEntry | undefined>;
}

export interface ActiveItemService extends ActiveItemReader {
  /** Sets (or with undefined clears) the active item and persists it. */
  set(id: string | undefined): Promise<void>;
}

export class ActiveItem implements ActiveItemService, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<ItemEntry | undefined>();
  readonly onDidChange = this.emitter.event;
  private readonly listener: { dispose(): void };

  constructor(
    private readonly state: vscode.Memento,
    private readonly catalog: CatalogReader,
  ) {
    this.listener = catalog.onDidChange((change) => {
      const id = this.id();
      if (!id) return;
      const slug = id.split('/')[0] ?? id;
      const touched =
        change.reset ||
        change.vaultExistsChanged ||
        [change.items?.added, change.items?.changed, change.items?.removed].some((l) => l?.includes(id)) ||
        [change.projects?.added, change.projects?.changed, change.projects?.removed].some((l) => l?.includes(slug));
      if (touched) this.emitter.fire(this.get());
    });
  }

  id(): string | undefined {
    const v = this.state.get<unknown>(ACTIVE_ITEM_STATE_KEY);
    return typeof v === 'string' && v ? v : undefined;
  }

  get(): ItemEntry | undefined {
    const id = this.id();
    const entry = id ? this.catalog.item(id) : undefined;
    return entry && !entry.archived && !entry.warning ? entry : undefined;
  }

  async set(id: string | undefined): Promise<void> {
    if (id === this.id()) return;
    await this.state.update(ACTIVE_ITEM_STATE_KEY, id || undefined);
    this.emitter.fire(this.get());
  }

  dispose(): void {
    this.listener.dispose();
    this.emitter.dispose();
  }
}
