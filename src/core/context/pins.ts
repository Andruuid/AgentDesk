// Pinned context files of a work item (S-13). No vscode import.
//
// `item.md` `pinned[]` holds one string per pin, in pin order:
//
//   vault:context/<file>         a file in the item's own `context/` folder
//                                (sub-paths allowed: `vault:context/a/b.md`)
//   repo:<repo-name>/<path>      a file in one of the project's repos
//
// Paths use `/`. `<repo-name>` is the folder name (basename) of an entry
// in the project's `repos[]`, compared case-insensitively; with two repos
// of the same folder name the first one in `repos[]` wins. When the item has
// a `worktree` folder that exists, it stands in for `repos[0]` (the repo the
// session runs in, S-20), so a pin of the item's main repo reads the
// item's branch. `..`, absolute paths and empty segments are invalid; an
// invalid or unresolvable pin is treated like a missing file.
//
// Pins are read once per session start (pinnedContents), never on render.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { CONTEXT_DIR } from '../vault/itemRepo';
import { type ContextSection, DEFAULT_BUDGETS, pinnedSections } from './systemContext';
import { resolveVaultPath } from '../vault/vaultReader';

export const VAULT_PIN_PREFIX = 'vault:';
export const REPO_PIN_PREFIX = 'repo:';

export type ParsedPin =
  | { readonly kind: 'vault'; /** Relative to the item folder, `/`-separated (`context/x.md`). */ readonly rel: string }
  | {
      readonly kind: 'repo';
      readonly repo: string;
      /** Relative to the repo root, `/`-separated. */ readonly rel: string;
    };

/** Where pins resolve: the item folder, the project's repos and the item's worktree. */
export interface PinBase {
  readonly itemDir: string;
  readonly repos: readonly string[];
  readonly worktree?: string | undefined;
}

/** Parses a `pinned[]` entry; undefined when it is not a valid pin. */
export function parsePin(pin: string): ParsedPin | undefined {
  const p = pin.trim();
  if (p.startsWith(VAULT_PIN_PREFIX)) {
    const rel = cleanRel(p.slice(VAULT_PIN_PREFIX.length));
    if (!rel) return undefined;
    const [first, ...rest] = rel.split('/');
    if (first !== CONTEXT_DIR || !rest.length) return undefined;
    return { kind: 'vault', rel };
  }
  if (p.startsWith(REPO_PIN_PREFIX)) {
    const rel = cleanRel(p.slice(REPO_PIN_PREFIX.length));
    if (!rel) return undefined;
    const [repo, ...rest] = rel.split('/');
    if (!repo || !rest.length) return undefined;
    return { kind: 'repo', repo, rel: rest.join('/') };
  }
  return undefined;
}

/** The pin of a file in the item's `context/` folder (`name` may be a sub-path). */
export function contextPin(name: string): string {
  return `${VAULT_PIN_PREFIX}${CONTEXT_DIR}/${name.replace(/\\/g, '/')}`;
}

/** Short display text: the path without the prefix (`context/ticket.md`, `shop-api/docs/pricing.md`). */
export function pinLabel(pin: string): string {
  const parsed = parsePin(pin);
  if (!parsed) return pin;
  return parsed.kind === 'vault' ? parsed.rel : `${parsed.repo}/${parsed.rel}`;
}

/** True when both strings name the same pin (`\`/`/`; case-insensitive on Windows and macOS). */
export function samePin(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return pinKey(a, platform) === pinKey(b, platform);
}

export function pinKey(pin: string, platform: NodeJS.Platform = process.platform): string {
  const n = pin.trim().replace(/\\/g, '/');
  return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
}

/** The folders a `repo:` pin's name may resolve in: the worktree first (repos[0] only), then the repo. */
function repoRoots(name: string, base: PinBase): string[] {
  const repos = base.repos.map((r) => r.trim()).filter(Boolean);
  const i = repos.findIndex((r) => repoName(r).toLowerCase() === name.toLowerCase());
  if (i < 0) return [];
  const roots = [resolveVaultPath(repos[i])];
  if (i === 0 && base.worktree?.trim()) roots.unshift(resolveVaultPath(base.worktree));
  return roots;
}

/** Folder name of a repo path (`C:\src\shop-api\` → `shop-api`). */
export function repoName(repoPath: string): string {
  return path.basename(resolveVaultPath(repoPath).replace(/[\\/]+$/, ''));
}

/**
 * Absolute paths a pin may resolve to, in order of preference (a `repo:` pin
 * of repos[0] tries the item's worktree first, then the repo); [] when the
 * pin is invalid or its repo is not in the project. Readers take the first
 * that exists.
 */
export function pinCandidates(pin: string, base: PinBase): string[] {
  const parsed = parsePin(pin);
  if (!parsed) return [];
  const roots = parsed.kind === 'vault' ? [base.itemDir] : repoRoots(parsed.repo, base);
  return roots.map((root) => path.join(root, ...parsed.rel.split('/')));
}

/** The first existing file a pin resolves to; undefined when missing. */
export async function resolvePin(pin: string, base: PinBase): Promise<string | undefined> {
  for (const file of pinCandidates(pin, base)) if (await isFile(file)) return file;
  return undefined;
}

/**
 * The pin of an absolute file path for an item: `vault:context/…` inside the
 * item's `context/`, `repo:<name>/…` inside one of the repos (or the
 * worktree, as repos[0]). Undefined when the file is in none of them.
 */
export function pinForPath(
  file: string,
  base: PinBase,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const inside = (root: string): string | undefined => {
    const fold = (p: string): string => {
      const n = path.normalize(p).replace(/[\\/]+$/, '');
      return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
    };
    const rel = path.relative(fold(root), fold(file));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
    // Keep the file's own case: take the same number of trailing characters from the original.
    const n = path.normalize(file).replace(/[\\/]+$/, '');
    return n.slice(n.length - rel.length).replace(/\\/g, '/');
  };
  const ctx = inside(path.join(base.itemDir, CONTEXT_DIR));
  if (ctx) return contextPin(ctx);
  const repos = base.repos.map((r) => r.trim()).filter(Boolean);
  const roots: { name: string; root: string }[] = [];
  if (repos[0] && base.worktree?.trim())
    roots.push({ name: repoName(repos[0]), root: resolveVaultPath(base.worktree) });
  for (const r of repos) roots.push({ name: repoName(r), root: resolveVaultPath(r) });
  for (const { name, root } of roots) {
    const rel = inside(root);
    if (rel) return `${REPO_PIN_PREFIX}${name}/${rel}`;
  }
  return undefined;
}

export interface PinContent {
  readonly pin: string;
  readonly label: string;
  /** Absolute path the pin resolved to. */
  readonly file: string;
  /** Text read (at most `maxChars`), or undefined for a binary file. */
  readonly text: string | undefined;
  /** True when the file is longer than what was read. */
  readonly cut: boolean;
}

/** Pins that do not resolve to a readable file. */
export async function missingPins(pins: readonly string[], base: PinBase): Promise<Set<string>> {
  const missing = new Set<string>();
  await Promise.all(
    pins.map(async (pin) => {
      if (!(await resolvePin(pin, base))) missing.add(pin);
    }),
  );
  return missing;
}

/**
 * Reads the pinned files, in pin order, at most `maxChars` characters each
 * (only that much is read from disk). Missing, invalid and unreadable pins
 * are left out. Binary files (a NUL byte in the start) have `text` undefined.
 */
export async function pinnedContents(pins: readonly string[], base: PinBase, maxChars: number): Promise<PinContent[]> {
  const read = await Promise.all(
    pins.map(async (pin): Promise<PinContent | undefined> => {
      const file = await resolvePin(pin, base);
      if (!file) return undefined;
      try {
        const handle = await fs.open(file, 'r');
        try {
          const stat = await handle.stat();
          if (!stat.isFile()) return undefined;
          // UTF-8 is at most 4 bytes per character; reading maxChars*4+4 bytes is enough for maxChars characters.
          const want = Math.min(stat.size, maxChars * 4 + 4);
          const buf = Buffer.alloc(want);
          const { bytesRead } = await handle.read(buf, 0, want, 0);
          const bytes = buf.subarray(0, bytesRead);
          const label = pinLabel(pin);
          if (bytes.subarray(0, 8192).includes(0)) return { pin, label, file, text: undefined, cut: false };
          let text = bytes.toString('utf8').replace(/^\uFEFF/, '');
          let cut = bytesRead < stat.size;
          if (text.length > maxChars) {
            text = text.slice(0, maxChars);
            cut = true;
          }
          return { pin, label, file, text, cut };
        } finally {
          await handle.close();
        }
      } catch {
        return undefined; // missing or unreadable: skipped
      }
    }),
  );
  return read.filter((c): c is PinContent => c !== undefined);
}

function cleanRel(s: string): string | undefined {
  const parts = s.replace(/\\/g, '/').split('/');
  if (!parts.length || parts.some((p) => !p || p === '.' || p === '..' || p.includes(':'))) return undefined;
  return parts.join('/');
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

/**
 * The system-context sections of an item's pins (S-13): read once, cut to
 * the shared `pinned` budget (later pins first), missing pins skipped.
 */
export async function pinnedContextSections(
  pins: readonly string[],
  base: PinBase,
  budget: number = DEFAULT_BUDGETS.pinned,
): Promise<ContextSection[]> {
  if (!pins.length) return [];
  return pinnedSections(await pinnedContents(pins, base, budget), budget);
}
