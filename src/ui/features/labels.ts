// Labels (S-08): "Labels…" on a work item (multi-select of existing labels;
// typing a new name creates it inline, then a color is picked) and
// "Manage Labels" (rename / recolor / delete). Labels come from the catalog
// (`catalog.labels()`), affected items from `itemsWithLabel(catalog.allItems())`.
// Core logic lives in core/vault/labelRepo + bulkItemUpdate.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { themeColorId } from '../../core/model/projectColors';
import type { BulkFailure } from '../../core/vault/bulkItemUpdate';
import { itemLabel, type ItemEntry } from '../../core/vault/itemRepo';
import {
  createLabel,
  deleteLabel,
  findLabel,
  itemsWithLabel,
  labelColor,
  labelKey,
  normalizeLabelName,
  recolorLabel,
  renameLabel,
  sameLabel,
  setItemLabels,
  unknownLabels,
  validateLabelName,
  type LabelChangeResult,
} from '../../core/vault/labelRepo';
import { VAULT_CONFIG_FILE, type Label } from '../../core/vault/vaultConfig';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { ItemNode } from '../tree/nodes/itemNode';
import type { Feature, FeatureContext } from './index';
import { deps, pickItem, showLocked, write } from './items';
import { pickColor } from './projects';

export const EDIT_ITEM_LABELS_COMMAND = 'agentdesk.editItemLabels';
export const MANAGE_LABELS_COMMAND = 'agentdesk.manageLabels';

export const labelsFeature: Feature = {
  id: 'labels',
  activate(ctx) {
    ctx.extension.subscriptions.push(
      vscode.commands.registerCommand(EDIT_ITEM_LABELS_COMMAND, (node?: AgentDeskNode) => editItemLabels(ctx, node)),
      vscode.commands.registerCommand(MANAGE_LABELS_COMMAND, () => manageLabels(ctx)),
    );
  },
};

/** Tinted tag icon of a label; neutral when unknown or uncolored. */
function labelIcon(labels: readonly Label[], name: string): vscode.ThemeIcon {
  const id = themeColorId(labelColor(labels, name));
  return new vscode.ThemeIcon('tag', id ? new vscode.ThemeColor(id) : undefined);
}

// ---------------------------------------------------------------- Labels… on an item

type LabelPickItem = vscode.QuickPickItem & { name: string; create?: boolean };

async function editItemLabels(ctx: FeatureContext, node?: AgentDeskNode): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const item = node instanceof ItemNode ? node.entry : await pickItem(ctx, 'Labels of');
  if (!item) return;
  if (!item.item) {
    void vscode.window.showErrorMessage(`AgentDesk: ${item.file} cannot be read (${item.warning}). Fix it first.`);
    return;
  }
  await ctx.catalog.ready();
  const labels = ctx.catalog.labels();
  const current = item.item.labels;
  const picked = await pickLabels(`AgentDesk: Labels of ${itemLabel(item)}`, labels, current);
  if (!picked) return;

  const toCreate = picked.filter((n) => !findLabel(labels, n) && !current.some((c) => sameLabel(c, n)));
  const colors = new Map<string, string>();
  for (const name of toCreate) {
    const color = await pickColor(`AgentDesk: color of the new label "${name}"`);
    if (color === undefined) return;
    colors.set(name, color);
  }
  // Keep the item's order for labels it keeps; new ones go last.
  const keep = current.filter((c) => picked.some((p) => sameLabel(p, c)));
  const added = picked.filter((p) => !current.some((c) => sameLabel(c, p)));
  const next = [...keep, ...added];
  if (next.length === current.length && next.every((n, i) => n === current[i])) return;

  await write(ctx, 'Labels', async () => {
    const root = ctx.vaultRoot();
    const spelled: string[] = [];
    for (const name of next) {
      const color = colors.get(name);
      spelled.push(color === undefined ? name : (await createLabel(root, name, color, deps(ctx))).name);
    }
    await setItemLabels(item.file, spelled, deps(ctx));
    await ctx.catalog.applyChanges([
      { path: item.file, kind: 'changed' },
      ...(colors.size ? [{ path: path.join(root, VAULT_CONFIG_FILE), kind: 'changed' as const }] : []),
    ]);
  });
}

/**
 * Multi-select of known labels plus the item's unknown ones (pre-checked).
 * Typing a name that does not exist offers "Create"; on accept it is added
 * to the selection. Undefined on cancel.
 */
function pickLabels(
  title: string,
  labels: readonly Label[],
  current: readonly string[],
): Promise<string[] | undefined> {
  const base: LabelPickItem[] = [
    ...labels.map((l) => ({ label: l.name, name: l.name, iconPath: labelIcon(labels, l.name), description: l.color })),
    ...current
      .filter((c) => !findLabel(labels, c))
      .map((c) => ({ label: c, name: c, iconPath: labelIcon(labels, c), description: 'not in agentdesk.json' })),
  ];
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick<LabelPickItem>();
    qp.title = title;
    qp.placeholder = 'Check labels, or type a new name to create it';
    qp.canSelectMany = true;
    qp.ignoreFocusOut = true;
    qp.items = base;
    qp.selectedItems = base.filter((b) => current.some((c) => sameLabel(c, b.name)));
    let selected = new Set(qp.selectedItems.map((i) => labelKey(i.name)));
    let done = false;

    const typed = (): string | undefined => {
      const n = normalizeLabelName(qp.value);
      return n && !validateLabelName(n) && !base.some((b) => sameLabel(b.name, n)) ? n : undefined;
    };
    qp.onDidChangeSelection((items) => (selected = new Set(items.map((i) => labelKey(i.name)))));
    qp.onDidChangeValue(() => {
      const n = typed();
      const problem = qp.value.trim() ? validateLabelName(qp.value) : undefined;
      const extra: LabelPickItem[] = n
        ? [{ label: `$(add) Create label "${n}"`, name: n, create: true, alwaysShow: true, description: 'press Enter' }]
        : problem && !base.some((b) => sameLabel(b.name, qp.value))
          ? [{ label: `$(warning) ${problem}`, name: '', alwaysShow: true }]
          : [];
      qp.items = [...extra, ...base];
      qp.selectedItems = base.filter((b) => selected.has(labelKey(b.name)));
    });
    qp.onDidAccept(() => {
      done = true;
      const names = base.filter((b) => selected.has(labelKey(b.name))).map((b) => b.name);
      const n = typed();
      if (n) names.push(n);
      resolve(names);
      qp.hide();
    });
    qp.onDidHide(() => {
      if (!done) resolve(undefined);
      qp.dispose();
    });
    qp.show();
  });
}

// ---------------------------------------------------------------- Manage Labels

async function manageLabels(ctx: FeatureContext): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  await ctx.catalog.ready();
  const labels = ctx.catalog.labels();
  const items = ctx.catalog.allItems();
  const unknown = unknownLabels(labels, items);
  if (!labels.length && !unknown.length) {
    void vscode.window.showInformationMessage('AgentDesk: there are no labels yet. Use "Labels…" on a work item.');
    return;
  }
  const count = (name: string): string => {
    const n = itemsWithLabel(items, name).length;
    return `${n} work item${n === 1 ? '' : 's'}`;
  };
  const picked = await vscode.window.showQuickPick(
    [
      ...labels.map((l) => ({
        label: l.name,
        description: `${l.color ?? 'no color'} · ${count(l.name)}`,
        iconPath: labelIcon(labels, l.name),
        name: l.name,
        known: true,
      })),
      ...unknown.map((n) => ({
        label: n,
        description: `not in ${VAULT_CONFIG_FILE} · ${count(n)}`,
        iconPath: labelIcon(labels, n),
        name: n,
        known: false,
      })),
    ],
    { title: 'AgentDesk: Manage Labels', placeHolder: 'Pick a label to rename, recolor or delete' },
  );
  if (!picked) return;

  const action = await vscode.window.showQuickPick(
    [
      { label: '$(edit) Rename…', id: 'rename' as const },
      {
        label: '$(symbol-color) ' + (picked.known ? 'Change color…' : `Add to ${VAULT_CONFIG_FILE} with a color…`),
        id: 'color' as const,
      },
      { label: '$(trash) Delete…', id: 'delete' as const },
    ],
    { title: `AgentDesk: Label "${picked.name}"` },
  );
  if (!action) return;
  if (action.id === 'color') return recolor(ctx, picked.name, picked.known);
  if (action.id === 'rename') return rename(ctx, picked.name);
  return remove(ctx, picked.name);
}

async function recolor(ctx: FeatureContext, name: string, known: boolean): Promise<void> {
  const current = findLabel(ctx.catalog.labels(), name)?.color;
  const color = await pickColor(`AgentDesk: color of "${name}"`, current);
  if (color === undefined) return;
  await write(ctx, 'Change label color', async () => {
    const root = ctx.vaultRoot();
    if (known) await recolorLabel(root, name, color, deps(ctx));
    else await createLabel(root, name, color, deps(ctx));
    await ctx.catalog.applyChanges([{ path: path.join(root, VAULT_CONFIG_FILE), kind: 'changed' }]);
  });
}

async function rename(ctx: FeatureContext, from: string): Promise<void> {
  const to = await vscode.window.showInputBox({
    title: `AgentDesk: Rename label "${from}"`,
    prompt: 'New name; every work item using the label is updated',
    value: from,
    ignoreFocusOut: true,
    validateInput: validateLabelName,
  });
  if (to === undefined || normalizeLabelName(to) === from) return;
  const target = findLabel(ctx.catalog.labels(), to);
  if (target && !sameLabel(target.name, from)) {
    const ok = await vscode.window.showWarningMessage(
      `"${target.name}" already exists. Merge "${from}" into it?`,
      { modal: true },
      'Merge',
    );
    if (ok !== 'Merge') return;
  }
  await runBulk(ctx, `Rename label "${from}" to "${normalizeLabelName(to)}"`, from, (root, targets) =>
    renameLabel(root, from, to, targets, deps(ctx)),
  );
}

async function remove(ctx: FeatureContext, name: string): Promise<void> {
  const n = itemsWithLabel(ctx.catalog.allItems(), name).length;
  const ok = await vscode.window.showWarningMessage(
    `Delete the label "${name}"? It is removed from ${n} work item${n === 1 ? '' : 's'} and from ${VAULT_CONFIG_FILE}.`,
    { modal: true },
    'Delete',
  );
  if (ok !== 'Delete') return;
  await runBulk(ctx, `Delete label "${name}"`, name, (root, targets) => deleteLabel(root, name, targets, deps(ctx)));
}

/**
 * Runs a rename/delete over the catalog's items using `name`, updates the
 * catalog, and names failed files with a "Retry" that reruns the same
 * (idempotent) operation.
 */
async function runBulk(
  ctx: FeatureContext,
  what: string,
  name: string,
  run: (root: string, targets: readonly ItemEntry[]) => Promise<LabelChangeResult>,
): Promise<void> {
  let result: LabelChangeResult | undefined;
  await write(ctx, what, async () => {
    await ctx.catalog.ready();
    const root = ctx.vaultRoot();
    const targets = itemsWithLabel(ctx.catalog.allItems(), name);
    result = await run(root, targets);
    const touched = new Set(result.updated);
    await ctx.catalog.applyChanges([
      ...targets.filter((t) => touched.has(t.id)).map((t) => ({ path: t.file, kind: 'changed' as const })),
      { path: path.join(root, VAULT_CONFIG_FILE), kind: 'changed' },
    ]);
  });
  if (!result) return;
  ctx.log.info(
    `${what}: ${result.updated.length} updated, ${result.unchanged.length} unchanged, ${result.failed.length} failed`,
  );
  if (!result.failed.length) return;
  for (const f of result.failed) ctx.log.error(`${what}: ${f.file}: ${f.error}`);
  const choice = await vscode.window.showErrorMessage(
    `AgentDesk: ${what} is incomplete. ${describeFailures(ctx, result.failed)} Close the file(s) and retry; items already done are skipped.`,
    'Retry',
    'Show Log',
  );
  if (choice === 'Retry') await runBulk(ctx, what, name, run);
  else if (choice === 'Show Log') ctx.log.show();
}

function describeFailures(ctx: FeatureContext, failed: readonly BulkFailure[]): string {
  const name = (f: BulkFailure): string => {
    const entry = ctx.catalog.item(f.id);
    return `${entry ? itemLabel(entry) : f.id} (${f.error.split(/\r?\n/, 1)[0]})`;
  };
  const shown = failed.slice(0, 3).map(name).join('; ');
  const more = failed.length > 3 ? ` and ${failed.length - 3} more` : '';
  return `Not updated: ${shown}${more}.`;
}
