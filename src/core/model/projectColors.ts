// Project / label / phase palette → colors (S-07). No vscode import.
//
// The tree tints icons with theme colors `agentdesk.projectColor.<name>`,
// contributed in package.json `contributes.colors` (one per PALETTE entry,
// defaults below; a test keeps the two in sync). Webviews and the status bar
// (S-09, S-10) use the hex values. Unknown or missing names get `undefined`
// so callers fall back to a neutral color.

import { PALETTE, type PaletteColor } from '../vault/vaultConfig';

export const PROJECT_COLOR_PREFIX = 'agentdesk.projectColor.';

export interface PaletteDefaults {
  readonly light: string;
  readonly dark: string;
  readonly highContrast: string;
  readonly highContrastLight: string;
}

/** Defaults of the contributed theme colors, per palette name. */
export const PALETTE_DEFAULTS: Readonly<Record<PaletteColor, PaletteDefaults>> = {
  gray: { light: '#6E7781', dark: '#8B949E', highContrast: '#C0C0C0', highContrastLight: '#4B4B4B' },
  red: { light: '#CF222E', dark: '#F85149', highContrast: '#FF6B6B', highContrastLight: '#B5200D' },
  orange: { light: '#BC4C00', dark: '#F0883E', highContrast: '#FFA657', highContrastLight: '#9A3B00' },
  yellow: { light: '#9A6700', dark: '#D29922', highContrast: '#FFD33D', highContrastLight: '#735C0F' },
  green: { light: '#1A7F37', dark: '#3FB950', highContrast: '#56D364', highContrastLight: '#116329' },
  teal: { light: '#0E7C86', dark: '#39C5CF', highContrast: '#56E0E8', highContrastLight: '#0A5C63' },
  blue: { light: '#0969DA', dark: '#58A6FF', highContrast: '#79C0FF', highContrastLight: '#0550AE' },
  purple: { light: '#8250DF', dark: '#BC8CFF', highContrast: '#D2A8FF', highContrastLight: '#6639BA' },
  pink: { light: '#BF3989', dark: '#F778BA', highContrast: '#FF9BCE', highContrastLight: '#99286E' },
};

export type ColorTheme = 'light' | 'dark' | 'highContrast' | 'highContrastLight';

/** Palette name, case/space-insensitive; undefined when not in PALETTE. */
export function paletteColor(name: string | undefined): PaletteColor | undefined {
  const n = name?.trim().toLowerCase();
  return n && (PALETTE as readonly string[]).includes(n) ? (n as PaletteColor) : undefined;
}

/** Theme color id of a palette name (`orange` → `agentdesk.projectColor.orange`). */
export function themeColorId(name: string | undefined): string | undefined {
  const c = paletteColor(name);
  return c && `${PROJECT_COLOR_PREFIX}${c}`;
}

/** Hex of a palette name for webviews and the status bar; dark theme by default. */
export function paletteHex(name: string | undefined, theme: ColorTheme = 'dark'): string | undefined {
  const c = paletteColor(name);
  return c && PALETTE_DEFAULTS[c][theme];
}

/** The `contributes.colors` entries; package.json must list exactly these. */
export function contributedColors(): { id: string; description: string; defaults: PaletteDefaults }[] {
  return PALETTE.map((c) => ({
    id: `${PROJECT_COLOR_PREFIX}${c}`,
    description: `AgentDesk palette color "${c}" (projects, labels, phases).`,
    defaults: PALETTE_DEFAULTS[c],
  }));
}

const CODICON_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Codicon used when a project has no icon, or an emoji icon (shown as label prefix). */
export const DEFAULT_PROJECT_CODICON = 'project';

/**
 * How to show a project's `icon`: a codicon id (`package`, also `$(package)`)
 * becomes the tree icon; anything else (an emoji) becomes a label prefix
 * next to the default codicon.
 */
export function projectIcon(icon: string | undefined): { codicon: string; prefix: string | undefined } {
  const raw = icon?.trim() ?? '';
  const id = /^\$\((.+)\)$/.exec(raw)?.[1] ?? raw;
  if (!id) return { codicon: DEFAULT_PROJECT_CODICON, prefix: undefined };
  if (CODICON_ID.test(id)) return { codicon: id, prefix: undefined };
  return { codicon: DEFAULT_PROJECT_CODICON, prefix: raw };
}
