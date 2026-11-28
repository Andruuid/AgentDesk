// Smoke test (S-03): runs in a real VS Code via @vscode/test-cli
// (.vscode-test.mjs). CI only; too slow for `npm run check`.
// Bundled to out/test/smoke by `npm run build:smoke`; never shipped
// (.vscodeignore is an allow-list).

import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

const EXTENSION_ID = 'agentdesk-dev.agentdesk';

describe('AgentDesk activation', () => {
  it('activates and registers its commands', async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(ext, `extension ${EXTENSION_ID} not found`);
    await ext.activate();
    assert.equal(ext.isActive, true);

    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes('agentdesk.newProject'), 'agentdesk.newProject is not registered');
    assert.ok(commands.includes('agentdesk.refreshTree'), 'agentdesk.refreshTree is not registered');
    assert.ok(commands.includes('agentdesk.newSession'), 'agentdesk.newSession is not registered');
    assert.ok(commands.includes('agentdesk.newSessionWith'), 'agentdesk.newSessionWith is not registered');
    for (const id of [
      'agentdesk.newItem',
      'agentdesk.renameItem',
      'agentdesk.changePhase',
      'agentdesk.openVaultFolder',
      'agentdesk.openSession',
      'agentdesk.renameSession',
      'agentdesk.moveSession',
      'agentdesk.editProject',
      'agentdesk.editItemLabels',
      'agentdesk.manageLabels',
      'agentdesk.setActiveItem',
      'agentdesk.clearActiveItem',
      'agentdesk.pickActiveItem',
      'agentdesk.openBoard',
      'agentdesk.markSessionDone',
      'agentdesk.openItem',
      'agentdesk.addContextFiles',
      'agentdesk.pinToWorkItem',
      'agentdesk.revealFilesTouched',
      'agentdesk.archive',
      'agentdesk.restore',
      'agentdesk.runAutoArchive',
      'agentdesk.createRepoLocalContext',
      'agentdesk.quickSwitch',
      'agentdesk.wrapUp',
      'agentdesk.continueItem',
      'agentdesk.search',
      'agentdesk.filterTree',
      'agentdesk.clearTreeFilter',
      'agentdesk.openInClaudeAgent',
      'agentdesk.openExternalSession',
      'agentdesk.openSettings',
    ]) {
      assert.ok(commands.includes(id), `${id} is not registered`);
    }
  });

  it('defaults the chat provider to copilot (S-18)', () => {
    assert.equal(vscode.workspace.getConfiguration('agentdesk').get('defaultProvider'), 'copilot');
  });

  it('sets and clears the active work item without touching .vscode/settings.json (S-09)', async () => {
    const folders = vscode.workspace.workspaceFolders ?? [];
    assert.ok(folders.length > 0, 'the smoke run should open a workspace folder (.vscode-test.mjs)');
    const settingsFiles = folders.map((f) => path.join(f.uri.fsPath, '.vscode', 'settings.json'));
    const before = await Promise.all(settingsFiles.map(readOrUndefined));

    const vault = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-smoke-vault-'));
    const itemDir = path.join(vault, 'projects', 'shop', 'items', 'SHOP-1-smoke');
    await fs.mkdir(itemDir, { recursive: true });
    await fs.writeFile(
      path.join(vault, 'projects', 'shop', 'project.md'),
      '---\nname: Shop\nicon: cart\ncolor: orange\n---\n',
    );
    await fs.writeFile(path.join(itemDir, 'item.md'), '---\nkey: SHOP-1\ntitle: Smoke\nphase: New\n---\n');
    const config = vscode.workspace.getConfiguration('agentdesk');
    await config.update('vaultPath', vault, vscode.ConfigurationTarget.Global);
    try {
      const id = 'shop/SHOP-1-smoke';
      let active: unknown;
      for (let i = 0; i < 50 && active !== id; i++) {
        active = await vscode.commands.executeCommand('agentdesk.setActiveItem', id);
        if (active !== id) await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(active, id, 'setActiveItem did not pick up the temp vault item');
      await vscode.commands.executeCommand('agentdesk.clearActiveItem');
      assert.equal(await vscode.commands.executeCommand('agentdesk.setActiveItem', id), id);
      await vscode.commands.executeCommand('agentdesk.clearActiveItem');
    } finally {
      await config.update('vaultPath', undefined, vscode.ConfigurationTarget.Global);
      // Windows: the vault watcher of the old path may still hold the folder
      // for a moment after the setting changes, so retry; a temp folder that
      // still can't be removed is left to the OS rather than failing the test.
      await fs
        .rm(vault, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
        .catch((err: unknown) => console.warn(`could not remove ${vault}: ${String(err)}`));
    }

    const after = await Promise.all(settingsFiles.map(readOrUndefined));
    assert.deepEqual(after, before, '.vscode/settings.json was created or changed');
    assert.equal(config.inspect('vaultPath')?.workspaceValue, undefined);
  });
});

async function readOrUndefined(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return undefined;
  }
}
