// Projects in the tree, and "AgentDesk: New Project" (S-03). S-07 adds "Edit Project".

import * as vscode from 'vscode';
import { LockTimeoutError } from '../../core/vault/sharedLock';
import { slugify } from '../../core/vault/slug';
import { PALETTE } from '../../core/vault/vaultConfig';
import { PROVIDER_IDS } from '../../core/vault/vaultReader';
import { ProjectExistsError, VaultWriteError, createProject, projectExists } from '../../core/vault/vaultWriter';
import { VaultLockedError } from '../../core/vault/writeLock';
import { ROOT_KIND } from '../tree/agentDeskTree';
import { MessageNode } from '../tree/nodes/messageNode';
import { ProjectNode } from '../tree/nodes/projectNode';
import type { Feature, FeatureContext } from './index';

export const NEW_PROJECT_COMMAND = 'agentdesk.newProject';

export const projectsFeature: Feature = {
  id: 'projects',
  activate(ctx) {
    const warned = new Set<string>();
    ctx.extension.subscriptions.push(
      vscode.commands.registerCommand(NEW_PROJECT_COMMAND, () => newProject(ctx)),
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

  const icon = await pickOrType(
    `${TITLE} (2/5): icon`,
    'Pick a codicon or type one (e.g. "rocket") or an emoji',
    ICONS.map((id) => ({ label: `$(${id}) ${id}`, value: id })),
  );
  if (icon === undefined) return;

  const color = await vscode.window.showQuickPick(
    PALETTE.map((c) => ({ label: c })),
    { title: `${TITLE} (3/5): color`, ignoreFocusOut: true },
  );
  if (!color) return;

  const repos = await pickRepos();
  if (repos === undefined) return;

  const provider = await vscode.window.showQuickPick(
    PROVIDER_IDS.map((id) => ({ label: id, description: id === 'copilot' ? 'GitHub Copilot' : 'Claude Code' })),
    { title: `${TITLE} (5/5): default provider`, ignoreFocusOut: true },
  );
  if (!provider) return;

  try {
    const created = await createProject(
      root,
      { name, icon, color: color.label, repos, defaultProvider: provider.label as (typeof PROVIDER_IDS)[number] },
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

function showLocked(ctx: FeatureContext): void {
  const s = ctx.writeLock.state;
  const reason = s.locked ? s.reason : 'unknown reason';
  void vscode.window.showErrorMessage(`AgentDesk: the vault is write-locked, nothing was written. ${reason}`);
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

async function pickRepos(): Promise<string[] | undefined> {
  const choice = await vscode.window.showQuickPick(
    [
      { label: '$(folder-opened) Choose folder(s)…', id: 'browse' },
      { label: '$(edit) Type path(s)…', id: 'type' },
      { label: '$(circle-slash) No repo yet', id: 'none' },
    ],
    { title: `${TITLE} (4/5): repo path(s)`, ignoreFocusOut: true },
  );
  if (!choice) return undefined;
  if (choice.id === 'none') return [];
  if (choice.id === 'browse') {
    const uris = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: true,
      openLabel: 'Use as project repo',
      defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
    });
    return uris?.map((u) => u.fsPath);
  }
  const typed = await vscode.window.showInputBox({
    title: `${TITLE} (4/5): repo path(s)`,
    prompt: 'One or more folders, separated by ";"',
    placeHolder: 'C:\\code\\shop-backend',
    value: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    ignoreFocusOut: true,
  });
  if (typed === undefined) return undefined;
  return typed
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}
