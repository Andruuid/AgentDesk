// Status bar text for the active work item (S-09). Pure; no vscode import.
//
// Text: `$(icon) Project › KEY · Phase` (no key → title). A codicon project
// icon renders as `$(id)`, an emoji icon as itself, no icon as `$(project)`.
// Color: a palette name → its theme color id (the UI layer wraps it in a
// ThemeColor, so it follows the user's theme; `paletteHex` stays available
// for webviews); a hand-written `#rgb`/`#rrggbb` is used as is.

import type { ItemEntry } from '../vault/itemRepo';
import type { ProjectEntry } from '../vault/vaultReader';
import { findPhase, type Phase } from './phases';
import { projectIcon, themeColorId } from './projectColors';

export type ActiveItemColor =
  { readonly kind: 'theme'; readonly id: string } | { readonly kind: 'hex'; readonly value: string };

export interface ActiveItemView {
  readonly text: string;
  readonly tooltip: string;
  readonly color: ActiveItemColor | undefined;
  /** True when the stored id points at a missing, archived or unreadable item. */
  readonly stale: boolean;
}

export const NO_ACTIVE_ITEM_TEXT = '$(target) No active item';

const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Color of a project `color` value; undefined → neutral. */
export function activeItemColor(color: string | undefined): ActiveItemColor | undefined {
  const id = themeColorId(color);
  if (id) return { kind: 'theme', id };
  const raw = color?.trim();
  return raw && HEX.test(raw) ? { kind: 'hex', value: raw } : undefined;
}

/** Status bar icon part of a project icon: `$(cart)` or the emoji itself. */
export function statusBarIcon(icon: string | undefined): string {
  const { codicon, prefix } = projectIcon(icon);
  return prefix ?? `$(${codicon})`;
}

type ItemInput = Pick<ItemEntry, 'id' | 'key' | 'title' | 'phase' | 'archived' | 'warning'>;
type ProjectInput = Pick<ProjectEntry, 'slug' | 'name' | 'project'>;

/**
 * View of the active item. `id` is the stored id; `item` its catalog entry
 * (undefined when missing); `project` its project entry.
 */
export function activeItemLabel(
  id: string | undefined,
  item: ItemInput | undefined,
  project: ProjectInput | undefined,
  phases: readonly Phase[],
): ActiveItemView {
  if (!id) {
    return {
      text: NO_ACTIVE_ITEM_TEXT,
      tooltip: 'AgentDesk: click to set the active work item',
      color: undefined,
      stale: false,
    };
  }
  const clickHint = 'Click to pick another work item.';
  if (!item) {
    return {
      text: `$(warning) ${id.split('/').pop() ?? id} (not found)`,
      tooltip: `AgentDesk: the active work item "${id}" is not in the vault (deleted or moved). ${clickHint}`,
      color: undefined,
      stale: true,
    };
  }
  const projectName = project?.name ?? item.id.split('/')[0] ?? '';
  const name = item.key ?? item.title;
  if (item.archived) {
    return {
      text: `$(archive) ${projectName} › ${name} (archived)`,
      tooltip: `AgentDesk: the active work item "${item.title}" is archived. ${clickHint}`,
      color: undefined,
      stale: true,
    };
  }
  const phase = findPhase(phases, item.phase)?.name ?? item.phase ?? 'no phase';
  const icon = statusBarIcon(project?.project?.icon);
  const title = item.key ? `${item.key} ${item.title}` : item.title;
  return {
    text: `${icon} ${projectName} › ${name} · ${phase}`,
    tooltip: `AgentDesk active work item\n${title}\nProject: ${projectName}\nPhase: ${phase}${item.warning ? `\n${item.warning}` : ''}\n${clickHint}`,
    color: activeItemColor(project?.project?.color),
    stale: !!item.warning,
  };
}
