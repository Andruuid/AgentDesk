// Read side of the vault, format v1. No vscode import.
//
// Performance rule 2: each function reads one level only. The tree asks
// for projects when the root is expanded; nothing below is touched.

import { promises as fs, type Dirent } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { splitFrontMatter } from './frontMatter';

export const PROVIDER_IDS = ['copilot', 'claude-code'] as const;

/** `project.md` front-matter, vault format v1 (S-20 adds the optional `defaultModel`, S-21 `notify`). Unknown keys are kept (hand edits, newer versions). */
export const projectFrontMatterSchema = z
  .object({
    name: z.string().trim().min(1),
    icon: z.string().optional(),
    color: z.string().optional(),
    repos: z.array(z.string()).default([]),
    defaultProvider: z.enum(PROVIDER_IDS).optional(),
    /** S-20: model id or family new sessions start with; absent = the provider's default. */
    defaultModel: z
      .union([z.string(), z.number().transform(String), z.null().transform(() => undefined)])
      .optional()
      .catch(undefined),
    /** S-21: `false` turns session notifications off for this project; absent = on. */
    notify: z.boolean().optional().catch(undefined),
  })
  .loose();

export type ProjectFrontMatter = z.infer<typeof projectFrontMatterSchema>;

export interface ProjectEntry {
  /** Folder name under `projects/`; stable id of the project. */
  readonly slug: string;
  readonly dir: string;
  readonly file: string;
  /** Display name: front-matter `name`, or the folder name if the file is invalid. */
  readonly name: string;
  /** Parsed front-matter; undefined when invalid. */
  readonly project: ProjectFrontMatter | undefined;
  /** Why the file could not be read; undefined when valid. */
  readonly warning: string | undefined;
}

/** Default vault root: `C:\AgentDeskVault` on Windows, `~/AgentDeskVault` elsewhere. */
export function defaultVaultPath(platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  return platform === 'win32' ? 'C:\\AgentDeskVault' : path.join(home, 'AgentDeskVault');
}

/** Resolves the `agentdesk.vaultPath` setting; empty means the default; `~` expands to home. */
export function resolveVaultPath(
  setting: string | undefined,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  const value = setting?.trim();
  if (!value) return defaultVaultPath(platform, home);
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2));
  return value;
}

/** True if the vault root exists and is a directory. Never creates anything. */
export async function vaultExists(root: string): Promise<boolean> {
  try {
    return (await fs.stat(root)).isDirectory();
  } catch {
    return false;
  }
}

/** Parses the text of a `project.md`. Pure; used by the reader and by tests. */
export function parseProjectFile(
  text: string,
): { project: ProjectFrontMatter; warning?: undefined } | { project?: undefined; warning: string } {
  const { frontMatter } = splitFrontMatter(text);
  if (frontMatter === undefined) return { warning: 'no front-matter' };
  let data: unknown;
  try {
    data = parseYaml(frontMatter);
  } catch (err) {
    return { warning: `invalid YAML: ${firstLine(err)}` };
  }
  const result = projectFrontMatterSchema.safeParse(data ?? {});
  if (!result.success) {
    return { warning: `invalid front-matter: ${z.prettifyError(result.error).replace(/\s*\n\s*/g, '; ')}` };
  }
  return { project: result.data };
}

/**
 * Lists `projects/<slug>/project.md` in the vault, sorted by name.
 * Folders without a `project.md` are skipped. A missing `projects/` folder
 * yields an empty list. One bad file never hides the others.
 */
export async function listProjects(root: string): Promise<ProjectEntry[]> {
  const projectsDir = path.join(root, 'projects');
  let dirents: Dirent[];
  try {
    dirents = await fs.readdir(projectsDir, { withFileTypes: true });
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  const entries = await Promise.all(
    dirents.filter((d) => d.isDirectory()).map((d) => readProject(projectsDir, d.name)),
  );
  return entries.filter((e): e is ProjectEntry => e !== undefined).sort(compareProjects);
}

/** Reads `projects/<slug>/project.md` only; undefined when the folder or file is gone (catalog, S-04). */
export function readProjectEntry(root: string, slug: string): Promise<ProjectEntry | undefined> {
  return readProject(path.join(root, 'projects'), slug);
}

/** Sort order of the project list: by name, case-insensitive. */
export function compareProjects(a: ProjectEntry, b: ProjectEntry): number {
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
}

async function readProject(projectsDir: string, slug: string): Promise<ProjectEntry | undefined> {
  const dir = path.join(projectsDir, slug);
  const file = path.join(dir, 'project.md');
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (isNotFound(err)) return undefined;
    return { slug, dir, file, name: slug, project: undefined, warning: `cannot read: ${firstLine(err)}` };
  }
  const parsed = parseProjectFile(text);
  return parsed.project
    ? { slug, dir, file, name: parsed.project.name, project: parsed.project, warning: undefined }
    : { slug, dir, file, name: slug, project: undefined, warning: parsed.warning };
}

function isNotFound(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function firstLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split(/\r?\n/, 1)[0] ?? msg;
}
