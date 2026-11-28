// "Open Vault Folder" (S-06): reveals a project's or work item's vault
// folder in the OS file explorer. From the palette it asks which one.

import * as vscode from 'vscode';
import type { AgentDeskNode } from '../tree/agentDeskTree';
import { ItemNode } from '../tree/nodes/itemNode';
import { ProjectNode } from '../tree/nodes/projectNode';
import type { Feature, FeatureContext } from './index';

export const OPEN_VAULT_FOLDER_COMMAND = 'agentdesk.openVaultFolder';

export const vaultFolderFeature: Feature = {
  id: 'vaultFolder',
  activate(ctx) {
    ctx.extension.subscriptions.push(
      vscode.commands.registerCommand(OPEN_VAULT_FOLDER_COMMAND, async (node?: AgentDeskNode) => {
        const dir =
          node instanceof ProjectNode ? node.entry.dir : node instanceof ItemNode ? node.entry.dir : await pick(ctx);
        if (!dir) return;
        try {
          await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(dir));
        } catch (err) {
          ctx.log.error(`Open Vault Folder failed for ${dir}`, err);
          void vscode.window.showErrorMessage(`AgentDesk: cannot open ${dir}`);
        }
      }),
    );
  },
};

async function pick(ctx: FeatureContext): Promise<string | undefined> {
  await ctx.catalog.ready();
  const root = ctx.catalog.root ?? ctx.vaultRoot();
  const entries: (vscode.QuickPickItem & { dir: string })[] = [
    { label: '$(folder) Vault root', description: root, dir: root },
  ];
  for (const p of ctx.catalog.projects()) {
    entries.push({ label: `$(project) ${p.name}`, description: p.dir, dir: p.dir });
    for (const i of ctx.catalog.itemsOf(p.slug)) {
      if (i.archived) continue;
      entries.push({
        label: `$(note) ${i.key ? `${i.key} ${i.title}` : i.title}`,
        description: p.name,
        detail: i.dir,
        dir: i.dir,
      });
    }
  }
  const picked = await vscode.window.showQuickPick(entries, {
    title: 'AgentDesk: Open Vault Folder',
    matchOnDescription: true,
  });
  return picked?.dir;
}
