import { describe, expect, it } from 'vitest';
import { defaultPhases } from '../model/phases';
import type { LiveEntry } from '../session/statusBus';
import type { ItemEntry } from '../vault/itemRepo';
import type { SessionEntry } from '../vault/sessionRepo';
import type { ProjectEntry } from '../vault/vaultReader';
import { buildSidebarModel, type SidebarCatalog } from './sidebarModel';

const project = (slug: string, color?: string): ProjectEntry => ({
  slug,
  dir: `/v/projects/${slug}`,
  file: `/v/projects/${slug}/project.md`,
  name: slug.toUpperCase(),
  project: { name: slug.toUpperCase(), ...(color ? { color } : {}) } as never,
  warning: undefined,
});

const item = (slug: string, folder: string, archived = false): ItemEntry => ({
  id: `${slug}/${folder}`,
  projectSlug: slug,
  folder,
  dir: `/v/projects/${slug}/items/${folder}`,
  file: `/v/projects/${slug}/items/${folder}/item.md`,
  key: undefined,
  title: folder,
  phase: 'Implementation',
  archived,
  item: { title: folder, labels: [], pinned: [], archived, created: '2026-01-01T00:00:00.000Z' } as never,
  warning: undefined,
});

const session = (id: string, itemId: string | undefined, updated: string, over: Partial<SessionEntry> = {}) =>
  ({
    file: `/v/s/${id}.md`,
    dir: '/v/s',
    itemId,
    id,
    title: id,
    titleSource: 'auto',
    provider: 'claude-code',
    model: undefined,
    billing: 'anthropic',
    status: 'idle',
    created: '2026-01-01T00:00:00.000Z',
    updated,
    archived: false,
    summary: undefined,
    filesTouched: [],
    warning: undefined,
    ...over,
  }) as SessionEntry;

function catalog(projects: ProjectEntry[], items: ItemEntry[], sessions: SessionEntry[]): SidebarCatalog {
  return {
    projects: () => projects,
    project: (slug) => projects.find((p) => p.slug === slug),
    itemsOf: (slug) => items.filter((i) => i.projectSlug === slug),
    allItems: () => items,
    item: (id) => items.find((i) => i.id === id),
    sessionsOfItem: (id) => sessions.filter((s) => s.itemId === id),
    inboxSessions: () => sessions.filter((s) => !s.itemId),
    allSessions: () => sessions,
    sessionById: (id) => sessions.find((s) => s.id === id),
    archivedProjects: () => [],
    archivedProject: () => undefined,
  };
}

const NOW = Date.parse('2026-11-28T12:00:00.000Z');

describe('buildSidebarModel', () => {
  const projects = [project('orca', 'blue')];
  const items = [item('orca', 'a'), item('orca', 'b'), item('orca', 'old', true)];
  const sessions = [
    session('s1', 'orca/a', '2026-11-20T10:00:00.000Z'),
    session('s2', 'orca/a', '2026-11-27T10:00:00.000Z'),
    session('s3', 'orca/b', '2026-11-28T09:00:00.000Z'),
    session('loose', undefined, '2026-11-01T00:00:00.000Z'),
  ];

  it('sorts sessions and items by last activity, newest first, and colors the banner', () => {
    const m = buildSidebarModel({
      catalog: catalog(projects, items, sessions),
      live: [],
      phases: defaultPhases(),
      now: NOW,
      archiveOpen: false,
    });
    const orca = m.projects[0]!;
    expect(orca.colors?.dark).toBe('#58A6FF');
    expect(orca.items.map((i) => i.id)).toEqual(['orca/b', 'orca/a']);
    expect(orca.items[1]!.sessions.map((s) => s.sessionId)).toEqual(['s2', 's1']);
    expect(orca.sessionCount).toBe(3);
    expect(m.unfiled.map((s) => s.sessionId)).toEqual(['loose']);
    expect(m.hasArchive).toBe(true);
    expect(m.archive).toBeUndefined();
  });

  it('floats live sessions up and counts them on the project', () => {
    const live: LiveEntry[] = [
      { sessionId: 's1', status: 'needs-input', folder: 'w', pid: 1, local: true, workItem: 'orca/a' },
    ];
    const m = buildSidebarModel({
      catalog: catalog(projects, items, sessions),
      live,
      phases: defaultPhases(),
      now: NOW,
      archiveOpen: true,
    });
    const orca = m.projects[0]!;
    expect(orca.items[0]!.id).toBe('orca/a');
    expect(orca.items[0]!.live).toBe('needs-input');
    expect(orca.items[0]!.sessions[0]).toMatchObject({
      sessionId: 's1',
      state: 'needs-input',
      context: 'session.live',
    });
    expect(orca.needsInput).toBe(1);
    expect(m.live).toHaveLength(1);
    expect(m.archive?.[0]?.items.map((i) => i.id)).toEqual(['orca/old']);
  });

  it('applies the tree filter', () => {
    const m = buildSidebarModel({
      catalog: catalog(projects, items, sessions),
      live: [],
      phases: defaultPhases(),
      now: NOW,
      archiveOpen: false,
      filter: {
        query: 'b',
        match: {
          items: new Set(['orca/b']),
          wholeItems: new Set(['orca/b']),
          sessions: new Set(),
          projects: new Set(['orca']),
          archivedProjects: new Set(),
          inbox: false,
          archivedInbox: false,
        },
      },
    });
    expect(m.projects[0]!.items.map((i) => i.id)).toEqual(['orca/b']);
    expect(m.unfiled).toEqual([]);
    expect(m.hasArchive).toBe(false);
    expect(m.filter).toBe('b');
  });
});
