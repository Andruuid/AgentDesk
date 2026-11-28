// Projects in the tree, "AgentDesk: New Project" (S-03) and "Edit Project" (S-07).

import * as vscode from 'vscode';
import { themeColorId } from '../../core/model/projectColors';
import { LockTimeoutError } from '../../core/vault/sharedLock';
import { slugify } from '../../core/vault/slug';
import { PALETTE } from '../../core/vault/vaultConfig';
import { PROVIDER_IDS, type ProjectEntry } from '../../core/vault/vaultReader';
import {
  ProjectExistsError,
  VaultWriteError,
  createProject,
  projectExists,
  updateProject,
  type ProjectPatch,
} from '../../core/vault/vaultWriter';
import { VaultLockedError } from '../../core/vault/writeLock';
import { ROOT_KIND } from '../tree/agentDeskTree';
import { MessageNode } from '../tree/nodes/messageNode';
import { ProjectNode } from '../tree/nodes/projectNode';
import type { Feature, FeatureContext } from './index';
import { pickProject } from './items';

export const NEW_PROJECT_COMMAND = 'agentdesk.newProject';
export const EDIT_PROJECT_COMMAND = 'agentdesk.editProject';

export const projectsFeature: Feature = {
  id: 'projects',
  activate(ctx) {
    const warned = new Set<string>();
    ctx.extension.subscriptions.push(
      vscode.commands.registerCommand(NEW_PROJECT_COMMAND, () => newProject(ctx)),
      vscode.commands.registerCommand(EDIT_PROJECT_COMMAND, (node?: unknown) => editProject(ctx, node)),
      ctx.tree.registerChildren(
        ROOT_KIND,
        async () => {
          // Performance rule 3: projects come from the catalog (S-04), not from disk.
          await ctx.catalog.ready();
          const root = ctx.catalog.root ?? ctx.vaultRoot();
          if (!ctx.catalog.vaultExists) {
            return [new MessageNode(`No vault at ${root}`, 'warning', 'Set agentdesk.vaultPath or create the folder.')];
          }
          const projects = ctx.catalog.projects();
          for (const p of projects) {
            const key = `${p.file}\u0000${p.warning ?? ''}`;
            if (p.warning && !warned.has(key)) {
              warned.add(key);
              ctx.log.warn(`Project "${p.slug}": ${p.warning} (${p.file})`);
            }
          }
          return projects.map((p) => new ProjectNode(p));
        },
        20,
      ),
    );
  },
};

const TITLE = 'AgentDesk: New Project';
const ICONS = [
  'project',
  'package',
  'server',
  'globe',
  'database',
  'device-mobile',
  'tools',
  'book',
  'beaker',
  'rocket',
];

type Provider = (typeof PROVIDER_IDS)[number];
const PROVIDER_LABELS: Record<Provider, string> = { copilot: 'GitHub Copilot', 'claude-code': 'Claude Code' };

async function newProject(ctx: FeatureContext): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const root = ctx.vaultRoot();

  const name = await vscode.window.showInputBox({
    title: `${TITLE} (1/5)`,
    prompt: 'Project name',
    placeHolder: 'Shop Backend',
    ignoreFocusOut: true,
    validateInput: async (value) => {
      if (!value.trim()) return 'Enter a name.';
      const slug = slugify(value);
      if (!slug) return 'Use at least one letter or digit.';
      if (await projectExists(root, slug)) return `A project folder "${slug}" already exists.`;
      return undefined;
    },
  });
  if (name === undefined) return;

  const icon = await pickIcon(`${TITLE} (2/5): icon`, 'Pick a codicon or type one (e.g. "rocket") or an emoji');
  if (icon === undefined) return;

  const color = await pickColor(`${TITLE} (3/5): color`);
  if (color === undefined) return;

  const repos = await pickRepos(`${TITLE} (4/5): repo path(s)`, []);
  if (repos === undefined) return;

  const provider = await pickProvider(`${TITLE} (5/5): default provider`);
  if (!provider) return;

  try {
    const created = await createProject(
      root,
      { name, icon, color, repos, defaultProvider: provider },
      { writeLock: ctx.writeLock, vaultLock: ctx.vaultLock },
    );
    ctx.log.info(`Created project "${name}" at ${created.file}`);
    ctx.projectsChanged();
  } catch (err) {
    if (err instanceof VaultLockedError) return showLocked(ctx);
    const message =
      err instanceof ProjectExistsError || err instanceof VaultWriteError || err instanceof LockTimeoutError
        ? err.message
        : `Could not create the project: ${err instanceof Error ? err.message : String(err)}`;
    ctx.log.error(`New Project failed: ${message}`, err);
    void vscode.window.showErrorMessage(`AgentDesk: ${message}`);
  }
}

// ---------------------------------------------------------------- Edit Project (S-07)

const EDIT_TITLE = 'AgentDesk: Edit Project';

type Field = 'name' | 'icon' | 'color' | 'repos' | 'defaultProvider';
type Draft = { -readonly [K in keyof ProjectPatch]: ProjectPatch[K] };

/**
 * Field menu: pick a field, change it, back to the menu. "Save" writes all
 * changes at once; Escape discards them. The folder slug never changes.
 */
async function editProject(ctx: FeatureContext, node: unknown): Promise<void> {
  if (!ctx.writeLock.isWritable) return showLocked(ctx);
  const target = node instanceof ProjectNode ? node.entry : await pickProject(ctx);
  if (!target) return;
  const entry: ProjectEntry = ctx.catalog.project(target.slug) ?? target;
  const current = entry.project;
  if (!current) {
    void vscode.window.showErrorMessage(
      `AgentDesk: ${entry.file} cannot be read (${entry.warning ?? 'invalid'}); fix it by hand first.`,
    );
    return;
  }

  const draft: Draft = {};
  const value = <K extends Field>(k: K): ProjectPatch[K] => (k in draft ? draft[k] : current[k]) as ProjectPatch[K];

  for (;;) {
    const changed = Object.keys(draft);
    const repos = value('repos') ?? [];
    const items: (vscode.QuickPickItem & { id: Field | 'save' })[] = [
      ...(changed.length
        ? [{ id: 'save' as const, label: '$(check) Save changes', description: changed.join(', ') }]
        : []),
      { id: 'name', label: '$(edit) Name', description: value('name') },
      { id: 'icon', label: '$(symbol-misc) Icon', description: value('icon') || '(default)' },
      { id: 'color', label: '$(symbol-color) Color', description: value('color') || '(none)' },
      { id: 'repos', label: '$(repo) Repo path(s)', description: repos.length ? repos.join('; ') : '(none)' },
      {
        id: 'defaultProvider',
        label: '$(hubot) Default provider',
        description: value('defaultProvider') ?? '(not set)',
      },
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: `${EDIT_TITLE}: ${entry.name} (folder ${entry.slug})`,
      placeHolder: changed.length ? 'Pick a field, or Save. Escape discards the changes.' : 'Pick a field to change',
      ignoreFocusOut: true,
    });
    if (!picked) return;
    if (picked.id === 'save') break;
    const next = await editField(picked.id, value);
    if (next !== undefined) (draft as Record<string, unknown>)[picked.id] = next;
  }

  try {
    const result = await updateProject(ctx.vaultRoot(), entry.slug, draft, {
      writeLock: ctx.writeLock,
      vaultLock: ctx.vaultLock,
    });
    if (!result.changed) return;
    ctx.log.info(`Edited project "${entry.slug}": ${Object.keys(draft).join(', ')}`);
    // Rescans the catalog now (no wait for the watcher) and fires
    // onDidChangeProjects, so the git-guard re-checks the new repos[].
    ctx.projectsChanged();
  } catch (err) {
    if (err instanceof VaultLockedError) return showLocked(ctx);
    const message =
      err instanceof VaultWriteError
        ? err.message
        : `Could not save the project: ${err instanceof Error ? err.message : String(err)}`;
    ctx.log.error(`Edit Project failed: ${message}`, err);
    void vscode.window.showErrorMessage(`AgentDesk: ${message}`);
  }
}

/** New value for one field; undefined when cancelled. `''` clears icon or color. */
async function editField(
  field: Field,
  value: <K extends Field>(k: K) => ProjectPatch[K],
): Promise<string | readonly string[] | undefined> {
  switch (field) {
    case 'name':
      return vscode.window.showInputBox({
        title: `${EDIT_TITLE}: name`,
        prompt: 'The project folder keeps its name.',
        value: value('name'),
        ignoreFocusOut: true,
        validateInput: (v) => (v.trim() ? undefined : 'Enter a name.'),
      });
    case 'icon': {
      const now = value('icon');
      return pickIcon(
        `${EDIT_TITLE}: icon`,
        `Pick a codicon, type one or an emoji; empty = default${now ? ` (now: ${now})` : ''}`,
      );
    }
    case 'color':
      return pickColor(`${EDIT_TITLE}: color`, value('color'));
    case 'repos':
      return pickRepos(`${EDIT_TITLE}: repo path(s)`, value('repos') ?? []);
    case 'defaultProvider':
      return pickProvider(`${EDIT_TITLE}: default provider`, value('defaultProvider'));
  }
}

// ---------------------------------------------------------------- shared pickers

function showLocked(ctx: FeatureContext): void {
  const s = ctx.writeLock.state;
  const reason = s.locked ? s.reason : 'unknown reason';
  void vscode.window.showErrorMessage(`AgentDesk: the vault is write-locked, nothing was written. ${reason}`);
}

function pickIcon(title: string, placeholder: string): Promise<string | undefined> {
  return pickOrType(
    title,
    placeholder,
    ICONS.map((id) => ({ label: `$(${id}) ${id}`, value: id })),
  );
}

async function pickProvider(title: string, current?: string): Promise<Provider | undefined> {
  const picked = await vscode.window.showQuickPick(
    PROVIDER_IDS.map((id) => ({
      id,
      label: id,
      description: `${PROVIDER_LABELS[id]}${id === current ? ' (current)' : ''}`,
    })),
    { title, ignoreFocusOut: true },
  );
  return picked?.id;
}

/** Palette QuickPick with tinted swatches. Undefined on cancel. */
export async function pickColor(title: string, current?: string): Promise<string | undefined> {
  const picked = await vscode.window.showQuickPick(
    PALETTE.map((c) => ({
      label: c,
      description: c === current ? '(current)' : undefined,
      iconPath: new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(themeColorId(c) ?? 'foreground')),
    })),
    { title, ignoreFocusOut: true },
  );
  return picked?.label;
}

/** QuickPick of suggestions that also accepts free text. Undefined on cancel; '' means none. */
function pickOrType(
  title: string,
  placeholder: string,
  items: readonly (vscode.QuickPickItem & { value: string })[],
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { value: string }>();
    qp.title = title;
    qp.placeholder = placeholder;
    qp.ignoreFocusOut = true;
    qp.items = items;
    let done = false;
    qp.onDidAccept(() => {
      done = true;
      const picked = qp.selectedItems[0];
      resolve(picked ? picked.value : qp.value.trim());
      qp.hide();
    });
    qp.onDidHide(() => {
      if (!done) resolve(undefined);
      qp.dispose();
    });
    qp.show();
  });
}

/** Repo paths. `current` is kept by "Add" and prefilled by "Type". Undefined on cancel. */
async function pickRepos(title: string, current: readonly string[]): Promise<string[] | undefined> {
  const has = current.length > 0;
  const choice = await vscode.window.showQuickPick(
    [
      { label: has ? '$(folder-opened) Replace with folder(s)…' : '$(folder-opened) Choose folder(s)…', id: 'browse' },
      ...(has ? [{ label: '$(add) Add folder(s)…', id: 'add' }] : []),
      { label: '$(edit) Type path(s)…', id: 'type' },
      { label: has ? '$(circle-slash) No repo' : '$(circle-slash) No repo yet', id: 'none' },
    ],
    { title, ignoreFocusOut: true },
  );
  if (!choice) return undefined;
  if (choice.id === 'none') return [];
  if (choice.id === 'browse' || choice.id === 'add') {
    const uris = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: true,
      openLabel: 'Use as project repo',
      defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
    });
    if (!uris) return undefined;
    const picked = uris.map((u) => u.fsPath);
    return choice.id === 'add' ? [...current, ...picked.filter((p) => !current.includes(p))] : picked;
  }
  const typed = await vscode.window.showInputBox({
    title,
    prompt: 'One or more folders, separated by ";"',
    placeHolder: 'C:\\code\\shop-backend',
    value: has ? current.join('; ') : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    ignoreFocusOut: true,
  });
  if (typed === undefined) return undefined;
  return typed
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}
