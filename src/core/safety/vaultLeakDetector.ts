// Vault leak detector (S-24, build prompt section 8, second line of
// defence). Pure: no fs, no vscode. Given a proposed agent write (path and
// content, or a shell command) and the vault root plus the fingerprints of
// the vault's context text files (vaultFingerprints.ts), it says why the
// write must be approved individually.
//
// Flags:
// - "writes into the vault": the target path is the vault root or under it.
//   Compared by `vaultPathKey` (normalized; case- and separator-insensitive
//   on Windows, case-insensitive on macOS). Relative paths are not judged.
// - "copies vault file <name>": the content equals a context file once line
//   endings are ignored (CRLF / CR → LF, a leading BOM and trailing newlines
//   dropped). Files whose normalized text has fewer than MIN_WHOLE_CHARS
//   non-whitespace characters are not fingerprinted (too many false alarms).
// - "copies <n> lines of vault file <name>": the 10-line rule. Both texts are
//   reduced to their **non-blank lines**, each trimmed and with whitespace
//   runs collapsed to one space (case kept). A window is WINDOW_LINES (10)
//   such consecutive lines; the content is flagged when one of its windows
//   equals a window of a context file. Windows with fewer than
//   MIN_WINDOW_CHARS letters or digits in total (ten `}` lines, a table
//   rule) are ignored on both sides. Windows are compared by a 53-bit hash
//   (two 32-bit line hashes folded per window); a collision can only cause a
//   false alarm, never a miss. `<n>` is the longest matching run.
// - "names a vault path" (shell commands, S-36/S-38): the command string
//   contains the vault root, compared case-insensitively on Windows/macOS
//   with `\` and `/` treated alike, also in its MSYS (`/c/…`), WSL
//   (`/mnt/c/…`) and `~/…` forms, followed by a path boundary. Best effort:
//   a relative path after `cd` is not seen; the per-turn git check
//   (turnChanges.ts) catches what a command copies anyway.
//
// The thresholds trade false alarms against misses (the plan's open
// question for S-24); they are constants here so they can be tuned.

import { createHash } from 'node:crypto';
import * as path from 'node:path';

export const WINDOW_LINES = 10;
/** A window needs at least this many letters/digits to count. */
export const MIN_WINDOW_CHARS = 60;
/** A whole-file fingerprint needs at least this many non-whitespace characters. */
export const MIN_WHOLE_CHARS = 16;

export type VaultFlagCode = 'writesIntoVault' | 'copiesVaultFile' | 'copiesVaultLines' | 'namesVaultPath';

export interface VaultFlag {
  readonly code: VaultFlagCode;
  /** Shown in red in the permission prompt. */
  readonly reason: string;
}

/** Fingerprints of the vault's context text files (built by vaultFingerprints.ts). */
export interface VaultFingerprintIndex {
  /** Whole normalized text hash → file name (e.g. `ticket.md`). */
  readonly whole: ReadonlyMap<string, string>;
  /** Window hash → file name. */
  readonly windows: ReadonlyMap<number, string>;
}

export const EMPTY_FINGERPRINTS: VaultFingerprintIndex = { whole: new Map(), windows: new Map() };

export interface ProposedWrite {
  /** Absolute target path. */
  readonly path?: string;
  /** Proposed new content of the file. */
  readonly content?: string;
  /** A shell command line. */
  readonly command?: string;
}

export interface DetectorOptions {
  readonly vaultRoot: string | undefined;
  readonly index?: VaultFingerprintIndex;
  readonly platform?: NodeJS.Platform;
  /** The user's home folder, for `~/…` forms in commands. */
  readonly home?: string;
}

// ---------------------------------------------------------------- normalization

/** Text with line endings ignored: LF only, no BOM, no trailing newlines. */
export function normalizeText(text: string): string {
  return text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n+$/, '');
}

/** Hash of the whole normalized text; undefined when it is too short to fingerprint. */
export function wholeHash(text: string): string | undefined {
  const n = normalizeText(text);
  if (n.replace(/\s+/g, '').length < MIN_WHOLE_CHARS) return undefined;
  return createHash('sha256').update(n, 'utf8').digest('hex');
}

/** Non-blank lines, trimmed, whitespace runs collapsed. */
export function normalizedLines(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim().replace(/\s+/g, ' ');
    if (line) out.push(line);
  }
  return out;
}

/**
 * One hash per window of WINDOW_LINES consecutive normalized lines
 * (`windows[i]` starts at line i); undefined for a window with too little
 * substance. Empty when the text has fewer than WINDOW_LINES lines.
 */
export function windowHashes(text: string): (number | undefined)[] {
  const lines = normalizedLines(text);
  if (lines.length < WINDOW_LINES) return [];
  const h1 = new Uint32Array(lines.length);
  const h2 = new Uint32Array(lines.length);
  const chars = new Uint32Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    let a = 0x811c9dc5;
    let b = 5381;
    let c = 0;
    for (let j = 0; j < line.length; j++) {
      const code = line.charCodeAt(j);
      a = Math.imul(a ^ code, 0x01000193);
      b = (Math.imul(b, 33) + code) | 0;
      if (isAlnum(code)) c++;
    }
    h1[i] = a >>> 0;
    h2[i] = b >>> 0;
    chars[i] = c;
  }
  const out: (number | undefined)[] = [];
  for (let start = 0; start + WINDOW_LINES <= lines.length; start++) {
    let a = 0;
    let b = 0;
    let c = 0;
    for (let k = start; k < start + WINDOW_LINES; k++) {
      a = (Math.imul(a, 0x9e3779b1) + h1[k]!) | 0;
      b = (Math.imul(b, 0x85ebca6b) ^ h2[k]!) | 0;
      c += chars[k]!;
    }
    // 32 bits of `a` and 21 bits of `b`: a safe integer, usable as a Map key.
    out.push(c < MIN_WINDOW_CHARS ? undefined : (a >>> 0) * 0x200000 + ((b >>> 0) & 0x1fffff));
  }
  return out;
}

function isAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code > 127;
}

// ---------------------------------------------------------------- paths

function pathApi(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/**
 * Comparable form of a path for `platform` (like sessionRepo's `pathKey`,
 * but with that platform's separators, so Windows paths are judged right
 * when tests run elsewhere).
 */
export function vaultPathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const api = pathApi(platform);
  const n = api.normalize(p).replace(/[\\/]+$/, '');
  return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
}

/** True when the absolute path `p` is the vault root or inside it. */
export function isInVault(p: string, vaultRoot: string, platform: NodeJS.Platform = process.platform): boolean {
  const api = pathApi(platform);
  if (!api.isAbsolute(p) || !vaultRoot) return false;
  const key = vaultPathKey(p, platform);
  const root = vaultPathKey(vaultRoot, platform);
  return key === root || key.startsWith(root + api.sep);
}

function slashForm(s: string, platform: NodeJS.Platform): string {
  const t = s.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  return platform === 'win32' || platform === 'darwin' ? t.toLowerCase() : t;
}

const BOUNDARY = /[\s/"'`;|&()<>,]/;

/** True when the shell command names the vault root (or a path in it). */
export function commandNamesVault(
  command: string,
  vaultRoot: string,
  platform: NodeJS.Platform = process.platform,
  home?: string,
): boolean {
  if (!command || !vaultRoot) return false;
  const root = slashForm(pathApi(platform).normalize(vaultRoot), platform).replace(/\/+$/, '');
  if (!root) return false;
  const forms = new Set([root]);
  const drive = /^([a-z]):\/(.*)$/i.exec(root);
  if (drive) {
    const [, letter, rest] = drive;
    forms.add(`/${letter!.toLowerCase()}/${rest}`.replace(/\/+$/, ''));
    forms.add(`/mnt/${letter!.toLowerCase()}/${rest}`.replace(/\/+$/, ''));
  }
  if (home) {
    const h = slashForm(home, platform).replace(/\/+$/, '');
    if (h && root.startsWith(h + '/')) forms.add(`~${root.slice(h.length)}`);
  }
  const cmd = slashForm(command, platform);
  for (const form of forms) {
    for (let at = cmd.indexOf(form); at >= 0; at = cmd.indexOf(form, at + 1)) {
      const next = cmd[at + form.length];
      if (next === undefined || BOUNDARY.test(next)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- content

/** Why `content` looks copied from a vault context file, or undefined. */
export function checkContent(content: string, index: VaultFingerprintIndex): VaultFlag | undefined {
  if (!index.whole.size && !index.windows.size) return undefined;
  const whole = wholeHash(content);
  const same = whole !== undefined ? index.whole.get(whole) : undefined;
  if (same) return { code: 'copiesVaultFile', reason: `copies vault file ${same}` };
  if (!index.windows.size) return undefined;
  let best: { name: string; run: number } | undefined;
  let runName: string | undefined;
  let run = 0;
  for (const h of windowHashes(content)) {
    const name = h === undefined ? undefined : index.windows.get(h);
    if (name && name === runName) run++;
    else {
      runName = name;
      run = name ? 1 : 0;
    }
    if (runName && (!best || run > best.run)) best = { name: runName, run };
  }
  if (!best) return undefined;
  const lines = best.run + WINDOW_LINES - 1;
  return { code: 'copiesVaultLines', reason: `copies ${lines} lines of vault file ${best.name}` };
}

/** Every flag of one proposed write (empty: nothing found). */
export function checkWrite(w: ProposedWrite, o: DetectorOptions): VaultFlag[] {
  const platform = o.platform ?? process.platform;
  const flags: VaultFlag[] = [];
  if (o.vaultRoot && w.path && isInVault(w.path, o.vaultRoot, platform)) {
    flags.push({ code: 'writesIntoVault', reason: 'writes into the vault' });
  }
  if (o.vaultRoot && w.command && commandNamesVault(w.command, o.vaultRoot, platform, o.home)) {
    flags.push({ code: 'namesVaultPath', reason: 'names a vault path' });
  }
  if (w.content !== undefined && o.index) {
    const c = checkContent(w.content, o.index);
    if (c) flags.push(c);
  }
  return flags;
}

/** The reason shown for a list of flags; undefined when there are none. */
export function flagReason(flags: readonly VaultFlag[]): string | undefined {
  return flags.length ? flags.map((f) => f.reason).join('; ') : undefined;
}
