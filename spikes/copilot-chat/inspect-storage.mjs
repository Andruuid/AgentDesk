// Prints the STRUCTURE (file layout, sizes, key names, value types) of VS Code's
// chat session store. Never prints string contents (privacy).
// Usage: node inspect-storage.mjs [workspaceStorageDir]
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2] ?? path.join(process.env.APPDATA, 'Code', 'User', 'workspaceStorage');
const shape = (v, depth = 0) => {
  if (v === null) return 'null';
  if (Array.isArray(v)) return depth > 3 ? 'array' : `array[${v.length}]` + (v.length ? `<${shape(v[0], depth + 1)}>` : '');
  if (typeof v === 'object') {
    if (depth > 3) return 'object';
    return '{' + Object.keys(v).map((k) => `${k}: ${shape(v[k], depth + 1)}`).join(', ') + '}';
  }
  return typeof v;
};

let files = [];
for (const ws of fs.readdirSync(root)) {
  const dir = path.join(root, ws, 'chatSessions');
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) files.push(path.join(dir, f));
}
const ext = {};
for (const f of files) ext[path.extname(f)] = (ext[path.extname(f)] ?? 0) + 1;
console.log('workspaces root:', root, 'session files:', files.length, 'by extension:', ext);
files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
if (process.env.LARGEST) files.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
const sample = files.find((f) => f.endsWith('.jsonl')) ?? files[0];
if (!sample) process.exit(0);
console.log('newest sample:', path.basename(sample), fs.statSync(sample).size, 'bytes');
const text = fs.readFileSync(sample, 'utf8');
if (sample.endsWith('.jsonl')) {
  const lines = text.split('\n').filter(Boolean);
  const kinds = {};
  lines.forEach((l, i) => {
    const o = JSON.parse(l);
    kinds[o.kind] = (kinds[o.kind] ?? 0) + 1;
    if (i < 1) console.log('line0 shape:', shape(o));
    else if (o.kind === 2 && !kinds.shown2) { kinds.shown2 = 1; console.log('kind2 sample keys:', o.k, shape(o.v)); }
    else if (i < 4) console.log(`line${i} keys:`, Object.keys(o), 'k:', shape(o.k));
  });
  console.log('lines:', lines.length, 'kind counts:', kinds);
} else {
  console.log('flat shape:', shape(JSON.parse(text)));
}
