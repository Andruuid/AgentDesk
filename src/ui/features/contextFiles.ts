// Context files and pins (S-13).
//
// - "Add Context Files…" (`agentdesk.addContextFiles`): open dialog,
//   multi-select, copies into the item's `context/` through
//   core/vault/contextRepo (asks first for files over 50 MB). From the tree's
//   item context menu, the palette (pick an item) and the detail panel.
// - "Pin to Work Item" (`agentdesk.pinToWorkItem`): VS Code's Explorer
//   context menu (multi-select) or the palette (active editor's file); pick
//   the item, the active item first. The file must be in the item's
//   `context/` or in one of its project's repos (pin format:
//   core/context/pins.ts).
// - The detail panel pins / unpins through `contextActions`.
//
// Pins are written to `item.md` `pinned[]` (itemRepo.setItemPin); the
// catalog is told right away so the panel and later sessions see them.

import * as vscode from 'vscode';
import { contextPin, pinForPath, samePin, type PinBase } from '../../core/context/pins';
import { addContextFile, contextSourceSizes, LARGE_CONTEXT_FILE_BYTES } from '../../core/vault/contextRepo';
import { itemLabel, setItemPin, type ItemEntry } from '../../core/vault/itemRepo';
import { VaultLockedError } from '../../core/vault/writeLock';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { ItemNode } from '../tree/nodes/itemNode';
import type { Feature, FeatureContext } from './index';
import { deps, pickItem, showLocked, write } from './items';

export const ADD_CONTEXT_FILES_COMMAND = 'agentdesk.addContextFiles';
export const PIN_TO_ITEM_COMMAND = 'agentdesk.pinToWorkItem';

/** What the detail panel (webviews/itemPanel.ts) calls for its context section. */
export interface ItemContextActions {
  addFiles(itemId: string): Promise<void>;
  pinContextFile(itemId: string, name: string): Promise<void>;
  unpin(itemId: string, pin: string): Promise<void>;
}

export function contextActions(ctx: FeatureContext): ItemContextActions {
  const entry = (itemId: string): ItemEntry | undefined => ctx.catalog.item(itemId);
  return {
    addFiles: async (itemId) => {
      const item = entry(itemId);
      if (item) await addFiles(ctx, item);
    },
    pinContextFile: async (itemId, name) => {
      const item = entry(itemId);
      if (item) await setPin(ctx, item, contextPin(name), true);
    },
    unpin: async (itemId, pin) => {
      const item = entry(itemId);
      if (item) await setPin(ctx, item, pin, false);
    },
  };
}

/** Where pins of `item` resolve (catalog data only). */
export function pinBase(ctx: FeatureContext, item: ItemEntry): PinBase {
  return {
    itemDir: item.dir,
    repos: ctx.catalog.project(item.projectSlug)?.project?.repos ?? [],
    worktree: item.item?.worktree,
  };
}

export const contextFilesFeature: Feature = {
  id: 'contextFiles',
  activate(ctx) {
    ctx.extension.subscriptions.push(
      vscode.commands.registerCommand(ADD_CONTEXT_FILES_COMMAND, async (arg?: AgentDeskNode | string) => {
        const item =
          arg instanceof ItemNode
            ? arg.entry
            : typeof arg === 'string'
              ? ctx.catalog.item(arg)
              : await pickItem(ctx, 'Add context files to');
        if (item) await addFiles(ctx, item);
      }),
      vscode.commands.registerCommand(PIN_TO_ITEM_COMMAND, (uri?: vscode.Uri, uris?: vscode.Uri[]) =>
        pinToItem(ctx, uris?.length ? uris : uri instanceof vscode.Uri ? [uri] : []),
      ),
    );
  },
};

async function addFiles(ctx: FeatureContext, item: ItemEntry): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: true,
    openLabel: 'Add to Context',
    title: `AgentDesk: Add Context Files to ${itemLabel(item)}`,
  });
  if (!picked?.length) return;
  const sizes = await contextSourceSizes(picked.map((u) => u.fsPath));
  let sources = sizes.filter((s) => s.size !== undefined);
  for (const s of sizes) if (s.size === undefined) ctx.log.warn(`Add Context Files: ${s.path} is not a file, skipped`);
  const large = sources.filter((s) => s.size! > LARGE_CONTEXT_FILE_BYTES);
  if (large.length) {
    const list = large.map((s) => `${baseName(s.path)} (${Math.round(s.size! / (1024 * 1024))} MB)`).join(', ');
    const copy = large.length === 1 ? 'Copy It' : 'Copy Them';
    const answer = await vscode.window.showWarningMessage(
      `AgentDesk: ${large.length === 1 ? 'this file is' : 'these files are'} over 50 MB: ${list}. Copy into the vault anyway?`,
      { modal: true },
      copy,
      'Skip Large Files',
    );
    if (answer === undefined) return; // cancelled: copy nothing
    if (answer !== copy) sources = sources.filter((s) => !large.includes(s));
  }
  if (!sources.length) return;
  const failed: string[] = [];
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'AgentDesk: copying context files…' },
    async () => {
      for (const s of sources) {
        try {
          const a = await addContextFile(item.dir, s.path, deps(ctx));
          if (a.name !== baseName(s.path)) ctx.log.info(`Add Context Files: ${s.path} saved as ${a.name} (name taken)`);
        } catch (err) {
          if (err instanceof VaultLockedError) {
            showLocked(ctx);
            break;
          }
          const message = err instanceof Error ? err.message : String(err);
          ctx.log.error(`Add Context Files: copying ${s.path} failed: ${message}`, err);
          failed.push(`${baseName(s.path)}: ${message}`);
        }
      }
    },
  );
  if (failed.length) void vscode.window.showErrorMessage(`AgentDesk: not copied — ${failed.join('; ')}`);
}

async function setPin(ctx: FeatureContext, item: ItemEntry, pin: string, on: boolean): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  await write(ctx, on ? 'Pin' : 'Unpin', async () => {
    const changed = await setItemPin(item.file, pin, on, (a, b) => samePin(a, b), deps(ctx));
    if (changed) await ctx.catalog.applyChanges([{ path: item.file, kind: 'changed' }]);
  });
}

async function pinToItem(ctx: FeatureContext, uris: readonly vscode.Uri[]): Promise<void> {
  if (!uris.length) {
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active) uris = [active];
  }
  const files = uris.filter((u) => u.scheme === 'file');
  if (!files.length) {
    void vscode.window.showInformationMessage('AgentDesk: pick a file in the Explorer to pin it to a work item.');
    return;
  }
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const item = await pickItemActiveFirst(ctx);
  if (!item) return;
  const base = pinBase(ctx, item);
  const project = ctx.catalog.project(item.projectSlug)?.name ?? item.projectSlug;
  const pins: string[] = [];
  const outside: string[] = [];
  for (const u of files) {
    const pin = pinForPath(u.fsPath, base);
    if (pin) pins.push(pin);
    else outside.push(baseName(u.fsPath));
  }
  if (outside.length) {
    void vscode.window.showWarningMessage(
      `AgentDesk: ${outside.join(', ')} ${outside.length === 1 ? 'is' : 'are'} not in a repository of "${project}" or in the item's context folder, so not pinned. Add the repository with Edit Project.`,
    );
  }
  for (const pin of pins) await setPin(ctx, item, pin, true);
  if (pins.length) {
    void vscode.window.showInformationMessage(
      `AgentDesk: pinned ${pins.length === 1 ? baseName(files[0]!.fsPath) : `${pins.length} files`} to ${itemLabel(item)}.`,
    );
  }
}

/** Item QuickPick with the active item on top (the default). */
async function pickItemActiveFirst(ctx: FeatureContext): Promise<ItemEntry | undefined> {
  await ctx.catalog.ready();
  const active = ctx.activeItem.get();
  const items = ctx.catalog.allItems().filter((i) => !i.archived && !i.warning);
  if (!items.length) {
    void vscode.window.showInformationMessage('AgentDesk: there are no work items yet.');
    return undefined;
  }
  const ordered = active ? [active, ...items.filter((i) => i.id !== active.id)] : items;
  const picked = await vscode.window.showQuickPick(
    ordered.map((i) => ({
      label: itemLabel(i),
      description: `${ctx.catalog.project(i.projectSlug)?.name ?? i.projectSlug}${i.id === active?.id ? ' · active' : ''}`,
      item: i,
    })),
    { title: 'AgentDesk: Pin to Work Item…', matchOnDescription: true },
  );
  return picked?.item;
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() ?? p;
}
