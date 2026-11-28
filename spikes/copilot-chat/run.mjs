// Runs ext/probe.js in the INSTALLED VS Code with a throwaway profile.
// Usage: node run.mjs   (from spikes/copilot-chat)
import { runTests } from '@vscode/test-electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const code = process.env.VSCODE_EXE ?? path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-chat-spike-'));
const udd = path.join(tmp, 'user-data');
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(workspace, { recursive: true });
fs.writeFileSync(path.join(workspace, 'README.md'), '# spike workspace\n');
process.env.SPIKE_TMP = tmp;
process.env.SPIKE_UDD = udd;
console.log('tmp', tmp);
await runTests({
  vscodeExecutablePath: code,
  extensionDevelopmentPath: path.join(here, 'ext'),
  extensionTestsPath: path.join(here, 'ext', 'probe.js'),
  launchArgs: [workspace, `--user-data-dir=${udd}`, `--extensions-dir=${path.join(tmp, 'exts')}`, '--skip-welcome', '--skip-release-notes'],
  extensionTestsEnv: { SPIKE_TMP: tmp, SPIKE_UDD: udd },
});
