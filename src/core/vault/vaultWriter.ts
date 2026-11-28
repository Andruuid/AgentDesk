// Write side of the vault, format v1. No vscode import.
//
// Rules for every write (docs/golive-open.md):
// - `writeLock.assertWritable()` first: a vault the git-guard locked gets nothing.
// - Every file goes through atomicWrite (temp file + rename).
// - Read-modify-write of shared files (agentdesk.json) runs under the
//   cross-window vault lock and re-reads the file inside it, so changes made
//   by other windows survive. Single-file writes (project.md) need no lock.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { isSameOrUnder } from '../git/gitGuard';
import { atomicWrite, type AtomicWriteOptions } from './atomicWrite';
import type { SharedLock } from './sharedLock';
import { slugify } from './slug';
import {
  VAULT_CONFIG_FILE,
  defaultVaultConfig,
  readVaultConfig,
  serializeVaultConfig,
  type VaultConfig,
} from './vaultConfig';
import { PROVIDER_IDS, resolveVaultPath, type ProjectFrontMatter } from './vaultReader';
import type { WriteLock } from './writeLock';

export interface VaultWriteDeps {
  /** In-process guard driven by the git-guard (S-02). */
  readonly writeLock: WriteLock;
  /** Cross-window lock, `<globalStorage>/runtime/vault.lock`. */
  readonly vaultLock: SharedLock;
  readonly atomic?: AtomicWriteOptions;
}

export interface NewProjectInput {
  readonly name: string;
  /** Codicon id (e.g. `package`) or an emoji. */
  readonly icon?: string;
  /** Palette color name (see PALETTE). */
  readonly color?: string;
  readonly repos?: readonly string[];
  readonly defaultProvider?: (typeof PROVIDER_IDS)[number];
}

export interface CreatedProject {
  readonly slug: string;
  readonly dir: string;
  readonly file: string;
}

export class ProjectExistsError extends Error {
  constructor(readonly slug: string) {
    super(`A project folder "${slug}" already exists.`);
    this.name = 'ProjectExistsError';
  }
}

export class VaultWriteError extends Error {
  override name = 'VaultWriteError';
}

/** `projects/<slug>` of a new project. */
export function projectDir(root: string, slug: string): string {
  return path.join(root, 'projects', slug);
}

/** True if `projects/<slug>/project.md` or the folder exists. */
export async function projectExists(root: string, slug: string): Promise<boolean> {
  try {
    await fs.stat(projectDir(root, slug));
    return true;
  } catch {
    return false;
  }
}

/** The text of a new `project.md`: front-matter only, the body is for hand-written notes. */
export function buildProjectFile(input: NewProjectInput): string {
  const fm: Partial<ProjectFrontMatter> = { name: input.name.trim() };
  if (input.icon?.trim()) fm.icon = input.icon.trim();
  if (input.color?.trim()) fm.color = input.color.trim();
  fm.repos = cleanRepos(input.repos);
  if (input.defaultProvider) fm.defaultProvider = input.defaultProvider;
  return `---\n${stringifyYaml(fm)}---\n`;
}

/**
 * Creates `projects/<slug>/project.md` (slug from the name) and, on the first
 * write to this vault, `agentdesk.json`. Creates the vault folder if needed.
 */
export async function createProject(
  root: string,
  input: NewProjectInput,
  deps: VaultWriteDeps,
): Promise<CreatedProject> {
  deps.writeLock.assertWritable();
  const name = input.name.trim();
  if (!name) throw new VaultWriteError('The project name is empty.');
  if (!PROVIDER_IDS.includes(input.defaultProvider ?? 'copilot')) {
    throw new VaultWriteError(`Unknown provider "${input.defaultProvider}".`);
  }
  const slug = slugify(name);
  if (!slug) throw new VaultWriteError(`"${name}" has no letters or digits to name a folder with.`);
  for (const repo of cleanRepos(input.repos)) {
    // Same rule as the git-guard, checked before writing so the vault never
    // ends up listing a repo that contains it.
    if (isSameOrUnder(root, resolveVaultPath(repo))) {
      throw new VaultWriteError(`The vault ${root} is inside the repo ${repo}; pick a vault outside it.`);
    }
  }
  if (await projectExists(root, slug)) throw new ProjectExistsError(slug);

  await ensureVaultConfig(root, deps);
  const dir = projectDir(root, slug);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'project.md');
  deps.writeLock.assertWritable();
  await atomicWrite(file, buildProjectFile({ ...input, name }), deps.atomic);
  return { slug, dir, file };
}

/** Writes the default `agentdesk.json` if the vault has none yet. Never rewrites an existing file. */
export async function ensureVaultConfig(root: string, deps: VaultWriteDeps): Promise<void> {
  deps.writeLock.assertWritable();
  await deps.vaultLock.withLock(async () => {
    const read = await readVaultConfig(root);
    if (read.exists) return;
    deps.writeLock.assertWritable();
    await fs.mkdir(root, { recursive: true });
    await atomicWrite(path.join(root, VAULT_CONFIG_FILE), serializeVaultConfig(defaultVaultConfig()), deps.atomic);
  });
}

/**
 * Read-modify-write of `agentdesk.json` under the vault lock. `mutate` gets
 * the freshly read config (defaults if missing) and changes it in place or
 * returns a replacement. Unknown fields are kept. An invalid file is never
 * overwritten: the call throws and the file stays as it is.
 */
export async function updateVaultConfig(
  root: string,
  mutate: (config: VaultConfig) => VaultConfig | void,
  deps: VaultWriteDeps,
): Promise<VaultConfig> {
  deps.writeLock.assertWritable();
  return deps.vaultLock.withLock(async () => {
    const read = await readVaultConfig(root);
    if (!read.config) throw new VaultWriteError(`Cannot update ${VAULT_CONFIG_FILE}: ${read.warning}`);
    const before = serializeVaultConfig(read.config);
    const draft = structuredClone(read.config);
    const next = mutate(draft) ?? draft;
    const text = serializeVaultConfig(next);
    if (read.exists && text === before) return next;
    deps.writeLock.assertWritable();
    await fs.mkdir(root, { recursive: true });
    await atomicWrite(path.join(root, VAULT_CONFIG_FILE), text, deps.atomic);
    return next;
  });
}

function cleanRepos(repos: readonly string[] | undefined): string[] {
  return (repos ?? []).map((r) => r.trim()).filter((r) => r !== '');
}
