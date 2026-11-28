// Smoke test (S-03): runs in a real VS Code via @vscode/test-cli
// (.vscode-test.mjs). CI only; too slow for `npm run check`.
// Bundled to out/test/smoke by `npm run build:smoke`; never shipped
// (.vscodeignore is an allow-list).

import * as assert from 'node:assert/strict';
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
    for (const id of [
      'agentdesk.newItem',
      'agentdesk.renameItem',
      'agentdesk.changePhase',
      'agentdesk.openVaultFolder',
      'agentdesk.editProject',
      'agentdesk.editItemLabels',
      'agentdesk.manageLabels',
    ]) {
      assert.ok(commands.includes(id), `${id} is not registered`);
    }
  });

  it('defaults the chat provider to copilot (S-18)', () => {
    assert.equal(vscode.workspace.getConfiguration('agentdesk').get('defaultProvider'), 'copilot');
  });
});
