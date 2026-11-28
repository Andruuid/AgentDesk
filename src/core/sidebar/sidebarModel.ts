// Sidebar model: the snapshot the sidebar webview renders (replaces the
// native tree). Pure, no vscode import, catalog front-matter only
// (performance rule 3: no disk reads per render).
//
// Layout: live sessions (compact strip, any window), projects (banners) →
// work items → sessions, "Unfiled" (sessions without a work item, the old
// Inbox; empty = absent), Archive (lazy: groups only while open or filtered).
//
// Sort: sessions by last activity, newest first. Last activity is the
// session's front-matter `updated` (stamped on every save after a turn, a
// rename, a summary, a move), else `created`; a live session (running /
// needs input) counts as "now", so it floats to the top. Work items sort by
// their newest session (else their own updated / phase change / created),
// ties by key and title. Projects keep the catalog order (by name).
//
// S-34: with a filter, only matching projects, items and sessions remain
// (same rules as ui/tree/treeFilter.ts); the live strip is hidden.

import type { CatalogMatch } from '../index/filterMatch';
import { findPhase, type Phase } from '../model/phases';
import { paletteColor, PALETTE_DEFAULTS, projectIcon } from '../model/projectColors';
import { EXTERNAL_DESCRIPTION } from '../session/externalAgent';
import { billingLabel, sessionBilling, sessionKind } from '../session/sessionFile';
import type { LiveEntry } from '../session/statusBus';
import type { CatalogReader } from '../vault/catalog';
import { compareItems, itemLabel, type ItemEntry } from '../vault/itemRepo';
import { pathKey, type SessionEntry } from '../vault/sessionRepo';
import type { ProjectEntry } from '../vault/vaultReader';
import { itemActivity } from '../workflow/today';
import type {
  SidebarArchiveGroup,
  SidebarColors,
  SidebarItem,
  SidebarLive,
  SidebarModel,
  SidebarNotice,
  SidebarProject,
  SidebarSession,
} from '../../shared/protocol/sidebar';

export type SidebarCatalog = Pick<
  CatalogReader,
  | 'projects'
  | 'project'
  | 'itemsOf'
  | 'allItems'
  | 'item'
  | 'sessionsOfItem'
  | 'inboxSessions'
  | 'allSessions'
  | 'sessionById'
  | 'archivedProjects'
  | 'archivedProject'
>;

export interface SidebarInput {
  readonly catalog: SidebarCatalog;
  readonly live: readonly LiveEntry[];
  readonly phases: readonly Phase[];
  readonly now: number;
  readonly notices?: readonly SidebarNotice[];
  /** S-34 filter: the query and its catalog match. */
  readonly filter?: { readonly query: string; readonly match: CatalogMatch };
  /** Fill the archive groups (the webview has the Archive open). */
  readonly archiveOpen: boolean;
}

export function projectColors(color: string | undefined): SidebarColors | undefined {
  const c = paletteColor(color);
  return c ? { ...PALETTE_DEFAULTS[c] } : undefined;
}

function projectEmoji(p: ProjectEntry | undefined): string | undefined {
  return projectIcon(p?.project?.icon).prefix;
}

const CODICON_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The project's codicon as in the old tree (`projectIcon`); a warning for an invalid project. */
function projectCodicon(p: ProjectEntry | undefined): string {
  return p?.warning ? 'warning' : projectIcon(p?.project?.icon).codicon;
}

/** A phase codicon id, when it is one (the setting is free text). */
function codiconOrUndefined(id: string | undefined): string | undefined {
  return id && CODICON_ID.test(id) ? id : undefined;
}

function time(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? undefined : t;
}

/** Last activity of a saved session (epoch ms; 0 when unknown). */
export function sessionTime(s: Pick<SessionEntry, 'updated' | 'created'>): number {
  return time(s.updated) ?? time(s.created) ?? 0;
}

export function buildSidebarModel(input: SidebarInput): SidebarModel {
  const { catalog: c, now, phases } = input;
  const match = input.filter?.match;
  const liveById = new Map<string, LiveEntry>();
  for (const e of input.live) if (e.status === 'running' || e.status === 'needs-input') liveById.set(e.sessionId, e);

  const sessionVisible = (s: SessionEntry): boolean =>
    !match || (s.itemId !== undefined && match.wholeItems.has(s.itemId)) || match.sessions.has(pathKey(s.file));

  const session = (s: SessionEntry, archived: boolean, itemName?: string): SidebarSession => {
    const live = archived ? undefined : liveById.get(s.id);
    const external = sessionKind(s) === 'external';
    const state = live
      ? live.status === 'needs-input'
        ? 'needs-input'
        : 'running'
      : s.status === 'error'
        ? 'error'
        : s.status === 'done'
          ? 'done'
          : 'idle';
    const billing = sessionBilling(s);
    const owner = live && !live.local ? live.folder : undefined;
    const tooltip = s.warning
      ? `${s.file}\n${s.warning}`
      : [
          s.title,
          external
            ? (s.externalNote ?? EXTERNAL_DESCRIPTION)
            : `${s.provider ?? 'unknown provider'}${s.model ? ` · ${s.model}` : ''}`,
          ...(billing ? [billingLabel(billing)] : []),
          ...(owner ? [`Live in the window "${owner}"`] : []),
          s.file,
          ...(s.summary ? [s.summary] : []),
        ].join('\n');
    return {
      file: s.file,
      sessionId: s.id,
      title: s.title,
      state,
      ...(owner ? { owner } : {}),
      external,
      time: live ? now : sessionTime(s),
      ...(itemName ? { itemLabel: itemName } : {}),
      tooltip,
      context: archived ? 'archive.session' : s.warning ? 'session.invalid' : live ? 'session.live' : 'session',
    };
  };
  const byTime = (a: { time: number; title: string }, b: { time: number; title: string }): number =>
    b.time - a.time || a.title.localeCompare(b.title, undefined, { sensitivity: 'base' });

  // ---- projects
  const projects: SidebarProject[] = [];
  for (const p of c.projects()) {
    if (match && !match.projects.has(p.slug)) continue;
    const items: SidebarItem[] = [];
    const ordered = c
      .itemsOf(p.slug)
      .filter((i) => !i.archived && (!match || match.items.has(i.id)))
      .slice()
      .sort(compareItems);
    for (const i of ordered) items.push(itemRow(i));
    items.sort((a, b) => b.time - a.time); // stable: ties keep compareItems order
    let liveCount = 0;
    let needsInput = 0;
    for (const e of liveById.values()) {
      const itemId = e.workItem ?? c.sessionById(e.sessionId)?.itemId;
      if (!itemId?.startsWith(`${p.slug}/`)) continue;
      liveCount++;
      if (e.status === 'needs-input') needsInput++;
    }
    const sessionCount = c
      .itemsOf(p.slug)
      .filter((i) => !i.archived)
      .reduce((n, i) => n + c.sessionsOfItem(i.id).filter((s) => !s.archived).length, 0);
    const emoji = projectEmoji(p);
    const colors = projectColors(p.project?.color);
    projects.push({
      slug: p.slug,
      name: p.name,
      ...(emoji ? { emoji } : {}),
      icon: projectCodicon(p),
      ...(colors ? { colors } : {}),
      liveCount,
      needsInput,
      sessionCount,
      tooltip: p.warning ? `${p.file}\n${p.warning}` : p.dir,
      context: p.warning ? 'project.invalid' : 'project',
      items,
    });
  }

  function itemRow(i: ItemEntry): SidebarItem {
    const sessions = c
      .sessionsOfItem(i.id)
      .filter((s) => !s.archived && sessionVisible(s))
      .map((s) => session(s, false))
      .sort(byTime);
    let live: SidebarItem['live'];
    for (const e of liveById.values()) {
      const itemId = e.workItem ?? c.sessionById(e.sessionId)?.itemId;
      if (itemId !== i.id) continue;
      if (e.status === 'needs-input') live = 'needs-input';
      else live ??= 'running';
    }
    const own = itemActivity(i, undefined) ?? 0;
    const itemTime = Math.max(own, sessions[0]?.time ?? 0, live ? now : 0);
    const phase = findPhase(phases, i.phase);
    const label = itemLabel(i);
    // As the old tree (itemNode.ts): the phase codicon, a warning when invalid or the phase is unknown.
    const icon = i.warning || !phase ? 'warning' : (codiconOrUndefined(phase.icon) ?? 'circle-large-outline');
    return {
      id: i.id,
      label,
      ...((phase?.name ?? i.phase) ? { phase: phase?.name ?? i.phase } : {}),
      icon,
      phaseUnknown: !i.warning && !phase,
      ...(live ? { live } : {}),
      time: itemTime,
      tooltip: i.warning
        ? `${i.file}\n${i.warning}`
        : [
            label,
            phase ? `Phase: ${phase.name}` : i.phase ? `Unknown phase "${i.phase}"` : 'No phase set',
            ...(i.item?.labels.length ? [`Labels: ${i.item.labels.join(', ')}`] : []),
            i.dir,
          ].join('\n'),
      context: i.warning ? 'item.invalid' : 'item',
      sessions,
    };
  }

  // ---- unfiled (old Inbox)
  const unfiled =
    match && !match.inbox
      ? []
      : c
          .inboxSessions()
          .filter((s) => !s.archived && sessionVisible(s))
          .map((s) => session(s, false))
          .sort(byTime);

  // ---- live strip (old Today › Live)
  const live: SidebarLive[] = [];
  if (!match) {
    for (const e of liveById.values()) {
      const saved = c.sessionById(e.sessionId);
      const itemId = e.workItem ?? saved?.itemId;
      const item = itemId ? c.item(itemId) : undefined;
      const project = item ? c.project(item.projectSlug) : undefined;
      const where = [item ? itemLabel(item) : undefined, project?.name].filter(Boolean).join(' · ');
      const colors = projectColors(project?.project?.color);
      live.push({
        sessionId: e.sessionId,
        title: e.title ?? saved?.title ?? 'New session',
        status: e.status as 'running' | 'needs-input',
        ...(e.local ? {} : { owner: e.folder }),
        ...(where ? { where } : {}),
        ...(colors ? { colors } : {}),
      });
    }
    live.sort((a, b) =>
      a.status !== b.status ? (a.status === 'needs-input' ? -1 : 1) : a.title.localeCompare(b.title),
    );
  }

  // ---- archive
  const archivedSlugs = new Set(c.archivedProjects().map((p) => p.slug));
  for (const item of c.allItems()) if (item.archived) archivedSlugs.add(item.projectSlug);
  let archivedInbox = false;
  for (const s of c.allSessions()) {
    if (!s.archived) continue;
    if (!s.itemId) archivedInbox = true;
    else if (!c.item(s.itemId)?.archived) archivedSlugs.add(s.itemId.slice(0, s.itemId.indexOf('/')));
  }
  const slugVisible = (slug: string): boolean => !match || match.archivedProjects.has(slug);
  const inboxVisible = archivedInbox && (!match || match.archivedInbox);
  const hasArchive = inboxVisible || [...archivedSlugs].some(slugVisible);
  let archive: SidebarArchiveGroup[] | undefined;
  // Lazy: only while the Archive is open, or a filter is set (its archived matches show there).
  if ((input.archiveOpen || match) && hasArchive) {
    archive = [];
    if (inboxVisible) {
      archive.push({
        key: 'inbox',
        label: 'Unfiled',
        restorable: false,
        items: [],
        sessions: c
          .inboxSessions()
          .filter((s) => s.archived && sessionVisible(s))
          .map((s) => session(s, true))
          .sort(byTime),
      });
    }
    const groups: SidebarArchiveGroup[] = [];
    for (const slug of archivedSlugs) {
      if (!slugVisible(slug)) continue;
      const archivedProject = c.archivedProject(slug);
      const entry = archivedProject ?? c.project(slug);
      const items = c
        .itemsOf(slug)
        .filter((i) => i.archived && (!match || match.items.has(i.id)))
        .slice()
        .sort(compareItems)
        .map((i) => ({
          id: i.id,
          label: itemLabel(i),
          tooltip: i.warning ? `${i.file}\n${i.warning}` : `${itemLabel(i)}\n${i.dir}`,
          sessions: c
            .sessionsOfItem(i.id)
            .filter(sessionVisible)
            .map((s) => session(s, true))
            .sort(byTime),
        }));
      const prefix = `${slug}/`;
      const sessions: SidebarSession[] = [];
      for (const s of c.allSessions()) {
        if (!s.archived || !s.itemId?.startsWith(prefix) || !sessionVisible(s)) continue;
        const item = c.item(s.itemId);
        if (item?.archived) continue; // shown under its archived item
        sessions.push(session(s, true, item ? itemLabel(item) : s.itemId.slice(prefix.length)));
      }
      sessions.sort(byTime);
      const emoji = projectEmoji(entry);
      const colors = projectColors(entry?.project?.color);
      groups.push({
        key: slug,
        label: entry?.name ?? slug,
        slug,
        ...(emoji ? { emoji } : {}),
        icon: entry ? projectCodicon(entry) : 'project',
        ...(colors ? { colors } : {}),
        restorable: !!archivedProject,
        ...(archivedProject
          ? { note: 'archived project' }
          : c.project(slug)
            ? {}
            : { note: 'project no longer exists' }),
        items,
        sessions,
      });
    }
    groups.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
    archive.push(...groups);
  }

  const filterEmpty = !!match && !match.items.size && !match.sessions.size;
  return {
    notices: [...(input.notices ?? [])],
    ...(input.filter ? { filter: input.filter.query } : {}),
    filterEmpty,
    live,
    projects,
    unfiled,
    hasArchive,
    ...(archive ? { archive } : {}),
  };
}
