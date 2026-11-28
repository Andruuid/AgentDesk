// Folder names from display names. No vscode import.
// Deliberately small: S-06 replaces/extends this with the full slug module
// (item keys, length limits, collisions). Keep the signature.

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/**
 * Lower-case ASCII `a-z0-9` words joined by `-`, safe as a folder name on
 * Windows, macOS and Linux. Accents are folded (`Café` → `cafe`). Returns ''
 * when nothing usable is left; callers must reject that.
 */
export function slugify(name: string, maxLength = 60): string {
  let slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length > maxLength) slug = slug.slice(0, maxLength).replace(/-+$/, '');
  if (WINDOWS_RESERVED.test(slug)) slug = `${slug}-project`;
  return slug;
}
