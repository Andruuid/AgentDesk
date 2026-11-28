// Branch names for work items (S-28). Pure, no vscode.
//
// `feature/<KEY>-<slug>` (`feature/SHOP-482-checkout-discount-codes`), or
// `feature/<slug>` without a key, at most BRANCH_NAME_MAX characters.
// German umlauts are transliterated (ä→ae, ß→ss), other accents folded.
// Suggestions only use `A-Za-z0-9-_/`, so they always pass
// `git check-ref-format --branch`; `branchNameProblem` checks names the
// user typed against the same rules.

import { sanitizeKey } from '../vault/slug';

export const BRANCH_NAME_MAX = 60;
export const BRANCH_PREFIX = 'feature/';

const UMLAUTS: Readonly<Record<string, string>> = {
  ä: 'ae',
  ö: 'oe',
  ü: 'ue',
  Ä: 'Ae',
  Ö: 'Oe',
  Ü: 'Ue',
  ß: 'ss',
  ẞ: 'SS',
};

/** ä→ae, ö→oe, ü→ue, ß→ss, then other accents folded (`é` → `e`). */
export function transliterate(s: string): string {
  return s
    .replace(/[äöüÄÖÜßẞ]/g, (c) => UMLAUTS[c] ?? c)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '');
}

/** Lower-case `a-z0-9` words joined by `-`. */
export function branchSlug(title: string): string {
  return transliterate(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** The suggested branch; '' when neither key nor title has a letter or digit. */
export function suggestBranchName(key: string | undefined, title: string, maxLength = BRANCH_NAME_MAX): string {
  const room = maxLength - BRANCH_PREFIX.length;
  const k = sanitizeKey(transliterate(key ?? ''))
    .slice(0, room)
    .replace(/[-_]+$/, '');
  let slug = branchSlug(title);
  const slugRoom = k ? room - k.length - 1 : room;
  slug = slugRoom > 0 ? slug.slice(0, slugRoom).replace(/-+$/, '') : '';
  const rest = k && slug ? `${k}-${slug}` : k || slug;
  return rest ? BRANCH_PREFIX + rest : '';
}

/**
 * Why `name` is not a valid branch name (rules of `git check-ref-format
 * --branch`, plus the length limit), or undefined when it is valid.
 */
export function branchNameProblem(name: string, maxLength = BRANCH_NAME_MAX): string | undefined {
  if (!name) return 'Enter a branch name.';
  if (name.length > maxLength) return `At most ${maxLength} characters (now ${name.length}).`;
  if (name.startsWith('-')) return 'A branch name cannot start with "-".';
  if (name === '@' || name === 'HEAD') return `"${name}" is not allowed as a branch name.`;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return 'No spaces, control characters or any of ~ ^ : ? * [ \\.';
  if (name.includes('..')) return 'No "..".';
  if (name.includes('@{')) return 'No "@{".';
  if (name.startsWith('/') || name.endsWith('/') || name.includes('//')) {
    return 'No leading, trailing or double "/".';
  }
  if (name.endsWith('.')) return 'Cannot end with ".".';
  for (const part of name.split('/')) {
    if (part.startsWith('.')) return 'No part may start with ".".';
    if (part.endsWith('.lock')) return 'No part may end with ".lock".';
  }
  return undefined;
}
