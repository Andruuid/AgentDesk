// Folder names from display names (S-03, extended in S-06). No vscode import.
//
// Every name built here is a valid folder name on Windows, macOS and Linux:
// no `<>:"/\|?*` or control characters, no trailing dot or space, never a
// reserved device name (CON, PRN, AUX, NUL, COM1–9, LPT1–9, also with an
// extension such as `con.txt`). Collisions are resolved by the caller with
// `uniqueName` (`-2`, `-3`, …), compared case-insensitively because Windows
// and macOS folders are.

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** Max length of an item folder name; leaves room under Windows' 260-char path limit (worktrees, S-28). */
export const ITEM_FOLDER_MAX = 60;

/** True if `name` is a reserved device name on Windows (case-insensitive, with or without extension). */
export function isWindowsReserved(name: string): boolean {
  return WINDOWS_RESERVED.test(name);
}

/**
 * Lower-case ASCII `a-z0-9` words joined by `-`, safe as a folder name on
 * Windows, macOS and Linux. Accents are folded (`Café` → `cafe`). Returns ''
 * when nothing usable is left; callers must reject that.
 */
export function slugify(name: string, maxLength = 60): string {
  let slug = slugWords(name, maxLength);
  if (isWindowsReserved(slug)) slug = `${slug}-project`;
  return slug;
}

/**
 * The part of a work item key usable in a folder name: ASCII letters, digits,
 * `-` and `_`, case kept (`SHOP-482`). '' when nothing is left.
 */
export function sanitizeKey(key: string): string {
  return foldAccents(key)
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
}

/**
 * Folder name of a work item: `KEY-title-slug` (`SHOP-482-checkout-discount-codes`),
 * just the title slug without a key, at most `maxLength` characters. Returns ''
 * when neither key nor title has a letter or digit; callers must reject that.
 * Collisions are not handled here (see `uniqueName`).
 */
export function itemFolderName(key: string | undefined, title: string, maxLength = ITEM_FOLDER_MAX): string {
  const k = sanitizeKey(key ?? '')
    .slice(0, maxLength)
    .replace(/[-_]+$/, '');
  const room = k ? maxLength - k.length - 1 : maxLength;
  const t = room > 0 ? slugWords(title, room) : '';
  let name = k && t ? `${k}-${t}` : k || t;
  if (isWindowsReserved(name)) name = `${name}-item`;
  return name;
}

/**
 * `base`, or `base-2`, `base-3`, … — the first not in `taken`, compared
 * case-insensitively. The suffix never pushes the name past `maxLength`.
 */
export function uniqueName(base: string, taken: Iterable<string>, maxLength = ITEM_FOLDER_MAX): string {
  const used = new Set([...taken].map((n) => n.toLowerCase()));
  for (let n = 1; ; n++) {
    const candidate = withSuffix(base, n, maxLength);
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/** `base` for n = 1, else `base-<n>`, trimmed so the result fits in `maxLength`. */
export function withSuffix(base: string, n: number, maxLength = ITEM_FOLDER_MAX): string {
  if (n <= 1) return base;
  const suffix = `-${n}`;
  const head = base.slice(0, Math.max(1, maxLength - suffix.length)).replace(/[-_]+$/, '');
  return `${head}${suffix}`;
}

function slugWords(name: string, maxLength: number): string {
  let slug = foldAccents(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length > maxLength) slug = slug.slice(0, maxLength).replace(/-+$/, '');
  return slug;
}

function foldAccents(s: string): string {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '');
}
