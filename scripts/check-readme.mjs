// S-43 AC2: every setting, command and keybinding contributed in
// package.json is documented in README.md.
// - settings and commands: the id must appear in backticks (`agentdesk.x`);
// - keybindings: the command id, and each key (Windows/Linux and macOS),
//   written like `Ctrl+Alt+P`, case-insensitive.
// Run: node scripts/check-readme.mjs
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const readme = readFileSync(path.join(root, 'README.md'), 'utf8');
const lower = readme.toLowerCase();

/**
 * Commands that need not be documented. Empty on purpose: even the one
 * command hidden from the palette (`agentdesk.openExternalSession`, the click
 * action of an external stub session; `when: "false"`) is listed in the
 * README as internal. Add an id here only with a reason next to it.
 */
const UNDOCUMENTED_COMMANDS = new Set([]);

const c = pkg.contributes ?? {};
const missing = [];
const mentioned = (id) => readme.includes('`' + id + '`');

for (const id of Object.keys(c.configuration?.properties ?? {})) {
  if (!mentioned(id)) missing.push(`setting ${id}`);
}
for (const { command } of c.commands ?? []) {
  if (!UNDOCUMENTED_COMMANDS.has(command) && !mentioned(command)) missing.push(`command ${command}`);
}
/** `ctrl+alt+p` → `ctrl+alt+p` with the README's `+` spelling; chords keep their space. */
const keyText = (key) => key.trim().toLowerCase();
for (const kb of c.keybindings ?? []) {
  if (!mentioned(kb.command)) missing.push(`keybinding command ${kb.command}`);
  for (const key of [kb.key, kb.win, kb.linux, kb.mac].filter(Boolean)) {
    if (!lower.includes('`' + keyText(key) + '`')) missing.push(`keybinding ${key} (${kb.command})`);
  }
}

if (missing.length) {
  console.error(`check-readme: README.md does not mention:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}
const counts = [
  Object.keys(c.configuration?.properties ?? {}).length,
  (c.commands ?? []).length,
  (c.keybindings ?? []).length,
];
console.log(`check-readme: ${counts[0]} settings, ${counts[1]} commands, ${counts[2]} keybindings documented.`);
