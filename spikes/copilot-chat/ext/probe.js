// Runs inside the extension host (extensionTestsPath). Logs what public
// commands do. Never sends a request to a model (partial queries only).
const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const out = [];
const log = (...a) => { const s = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '); out.push(s); console.log('[probe]', s); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function tryCmd(id, ...args) {
  try {
    const r = await Promise.race([vscode.commands.executeCommand(id, ...args), sleep(15000).then(() => '<<timeout 15s>>')]);
    log(`exec ${id}`, 'args', args, '->', r === undefined ? 'undefined' : r);
    return r;
  } catch (e) { log(`exec ${id} THREW`, e && e.message); }
}
exports.run = async () => {
  log('vscode.version', vscode.version, 'workspace', vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath));
  log('stable vscode.chat keys', Object.keys(vscode.chat));
  await sleep(8000); // let chat / agent host register
  const all = await vscode.commands.getCommands(true);
  const chat = all.filter((c) => /chat/i.test(c));
  log('chat commands', chat.length);
  log('openNewSession*', chat.filter((c) => c.includes('openNewSession')));
  log('session-ish', chat.filter((c) => /session|history|export|import/i.test(c)));
  log('copilot-ish extensions', vscode.extensions.all.filter((e) => /copilot|chat/i.test(e.id)).map((e) => ({ id: e.id, v: e.packageJSON.version, active: e.isActive })));
  const copilot = vscode.extensions.getExtension('GitHub.copilot-chat');
  log('copilot-chat ext', copilot ? { version: copilot.packageJSON.version, active: copilot.isActive } : 'missing');
  // 1. Start: pre-filled (partial) prompt in agent mode with a file outside the workspace attached.
  const outside = path.join(process.env.SPIKE_TMP, 'outside-context.md');
  fs.writeFileSync(outside, '# outside workspace context file\n');
  await tryCmd('workbench.action.chat.newChat');
  await tryCmd('workbench.action.chat.open', { query: 'AgentDesk spike: hello (not sent)', isPartialQuery: true, mode: 'agent', attachFiles: [vscode.Uri.file(outside)] });
  await sleep(1500);
  // 4. Export the focused (unsent) chat to a path we control.
  const exp = path.join(process.env.SPIKE_TMP, 'export.json');
  await tryCmd('workbench.action.chat.export', vscode.Uri.file(exp));
  if (fs.existsSync(exp)) log('export requests', JSON.parse(fs.readFileSync(exp, 'utf8')).requests.length);
  log('export written?', fs.existsSync(exp), fs.existsSync(exp) ? Object.keys(JSON.parse(fs.readFileSync(exp, 'utf8'))) : '');
  // 3. Reopen: vscode.open on a local chat session URI (fake id) and openSessionInEditorGroup.
  const fake = vscode.Uri.from({ scheme: 'vscode-chat-session', authority: 'local', path: '/' + Buffer.from('spike-fake-id').toString('base64url') });
  await tryCmd('vscode.open', fake);
  await tryCmd('workbench.action.chat.openSessionInEditorGroup', [{ resource: fake }]);
  await sleep(1000);
  log('tabs', vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => ({ label: t.label, input: t.input && t.input.constructor && t.input.constructor.name, viewType: t.input && t.input.viewType, uri: t.input && t.input.uri && t.input.uri.toString() }))));
  // Storage folder of this (temp) profile.
  const ws = path.join(process.env.SPIKE_UDD, 'User', 'workspaceStorage');
  if (fs.existsSync(ws)) for (const d of fs.readdirSync(ws)) { const cs = path.join(ws, d, 'chatSessions'); log('workspaceStorage', d, fs.existsSync(cs) ? fs.readdirSync(cs) : '(no chatSessions)'); }
  fs.writeFileSync(path.join(process.env.SPIKE_TMP, 'probe-log.txt'), out.join('\n'));
};
