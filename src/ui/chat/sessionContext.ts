// Where a session runs and what it knows (S-20). No vscode import, so it
// runs in Node tests; the chat feature passes in the Inbox folder.
//
// - Item session: cwd = the item's `worktree` if that folder exists, else
//   the project's `repos[0]`; a project without repos gets no session (the
//   caller offers "Edit Project"). `extraReadDirs` = the item's `context/`.
//   The system context (core/context/systemContext.ts) has title, key,
//   phase, the `item.md` notes and the `context/` file names.
// - Inbox session: cwd = the first workspace folder or home, no context.
//
// Reads `item.md` and lists `context/` once per session start / resume,
// never on render. Pinned files (S-13, core/context/pins.ts) are read here
// too and come right after the item's own sections; S-26 (`handoff.md`)
// adds its sections through `extraSections`.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { pinnedContextSections } from '../../core/context/pins';
import { buildSystemContext, type ContextSection } from '../../core/context/systemContext';
import { isAtomicTempFile } from '../../core/vault/atomicWrite';
import { splitFrontMatter } from '../../core/vault/frontMatter';
import { CONTEXT_DIR, type ItemEntry } from '../../core/vault/itemRepo';
import { resolveVaultPath, type ProjectEntry } from '../../core/vault/vaultReader';
import type { StartSessionOptions } from '../../providers/types';

export type SessionPlace = Pick<StartSessionOptions, 'cwd' | 'extraReadDirs' | 'systemContext'> & {
  /** Lines for the chat (e.g. "the worktree is gone, using the repo"). */
  notices: string[];
};

export type PlaceResult = { ok: true; place: SessionPlace } | { ok: false; reason: 'noRepos'; message: string };

export interface PlaceOptions {
  /** Sections after the item's own (S-13 pins, S-26 handoff). */
  extraSections?: readonly ContextSection[];
}

export function inboxPlace(inboxCwd: string): SessionPlace {
  return { cwd: inboxCwd, extraReadDirs: [], systemContext: '', notices: [] };
}

/** The place of a session in `item`; `project` from the catalog (undefined when unreadable). */
export async function itemPlace(
  item: ItemEntry,
  project: ProjectEntry | undefined,
  opts: PlaceOptions = {},
): Promise<PlaceResult> {
  const notices: string[] = [];
  const repo = project?.project?.repos.find((r) => r.trim());
  let cwd: string | undefined;
  const worktree = item.item?.worktree?.trim();
  if (worktree) {
    const wt = resolveVaultPath(worktree);
    if (await isDirectory(wt)) cwd = wt;
    else if (repo) notices.push(`The worktree ${wt} of this item does not exist; the session runs in ${repo}.`);
  }
  if (!cwd) {
    if (!repo) {
      const name = project?.name ?? item.projectSlug;
      return {
        ok: false,
        reason: 'noRepos',
        message: `The project "${name}" has no repository, so a session in this work item has no folder to work in. Add a repo path with Edit Project.`,
      };
    }
    cwd = resolveVaultPath(repo);
    if (!(await isDirectory(cwd))) notices.push(`The repository folder ${cwd} does not exist.`);
  }
  const contextDir = path.join(item.dir, CONTEXT_DIR);
  const [notes, contextFiles, pinned] = await Promise.all([
    readNotes(item.file),
    listContextFiles(contextDir),
    // S-13: pinned files' contents, after the item's own sections.
    pinnedContextSections(item.item?.pinned ?? [], {
      itemDir: item.dir,
      repos: project?.project?.repos ?? [],
      worktree,
    }),
  ]);
  const systemContext = buildSystemContext(
    {
      projectName: project?.name,
      key: item.key,
      title: item.title,
      phase: item.phase,
      notes,
      contextFiles,
      contextDir: contextFiles.length ? contextDir : undefined,
    },
    [...pinned, ...(opts.extraSections ?? [])],
  );
  return { ok: true, place: { cwd, extraReadDirs: [contextDir], systemContext, notices } };
}

/** The body of `item.md` (the notes); '' when the file can't be read. */
export async function readNotes(file: string): Promise<string> {
  try {
    return splitFrontMatter(await fs.readFile(file, 'utf8')).body;
  } catch {
    return '';
  }
}

/** File names in `context/`, sorted; [] when the folder is missing. Sub-folders are listed with a trailing `/`. */
export async function listContextFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => !isAtomicTempFile(e.name) && (e.isFile() || e.isDirectory()))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
  } catch {
    return [];
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}
