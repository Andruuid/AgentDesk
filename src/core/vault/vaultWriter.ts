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
import { isMap, parseDocument, stringify as stringifyYaml, type Document } from 'yaml';
import { isSameOrUnder } from '../git/gitGuard';
import { atomicWrite, type AtomicWriteOptions } from './atomicWrite';
import { splitFrontMatter } from './frontMatter';
import type { SharedLock } from './sharedLock';
import { slugify } from './slug';
import {
  VAULT_CONFIG_FILE,
  defaultVaultConfig,
  readVaultConfig,
  serializeVaultConfig,
  type VaultConfig,
} from './vaultConfig';
import { PROVIDER_IDS, parseProjectFile, resolveVaultPath, type ProjectFrontMatter } from './vaultReader';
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
  assertReposOutsideVault(root, cleanRepos(input.repos));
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

/** Front-matter fields a patch may set; `undefined` removes the field. */
export type FrontMatterPatch = Readonly<Record<string, unknown>>;

/**
 * Applies `patch` to the YAML front-matter of a markdown file and returns the
 * new text. Pure. The body, BOM, line endings, key order, unknown keys and
 * YAML comments are kept. Throws VaultWriteError for front-matter that is not
 * valid YAML or not a mapping, so a broken hand edit is never overwritten.
 * `fileName` only names the file in error messages. Shared by `project.md`
 * (S-07) and `item.md` (S-06).
 */
export function patchFrontMatter(textIn: string, patch: FrontMatterPatch, fileName = 'the file'): string {
  const split = splitFrontMatter(textIn);
  let doc: Document;
  if (split.frontMatter === undefined) {
    doc = parseDocument('{}');
  } else {
    doc = parseDocument(split.frontMatter);
    if (doc.errors.length) throw new VaultWriteError(`${fileName} has invalid YAML: ${firstLine(doc.errors[0])}`);
    if (doc.contents === null) doc = parseDocument('{}');
    else if (!isMap(doc.contents)) throw new VaultWriteError(`${fileName} front-matter is not a key/value map.`);
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) doc.delete(k);
    else doc.set(k, v);
  }
  if (isMap(doc.contents)) doc.contents.flow = false;
  const eol = split.eol;
  const fm = doc.toString({ lineWidth: 0 }).replace(/\n/g, eol);
  return `${split.bom ? '﻿' : ''}---${eol}${fm}---${eol}${split.body}`;
}

/** Fields "Edit Project" may change. `undefined` leaves a field as it is; `''` (icon, color) removes it. */
export interface ProjectPatch {
  readonly name?: string;
  readonly icon?: string;
  readonly color?: string;
  readonly repos?: readonly string[];
  readonly defaultProvider?: (typeof PROVIDER_IDS)[number];
  /** S-20: default model of new sessions; `''` removes it. */
  readonly defaultModel?: string;
}

/**
 * Pure part of `updateProject`: validates and applies `patch` to the text of
 * a `project.md`. The folder slug is never derived from the new name.
 */
export function patchProjectText(textIn: string, patch: ProjectPatch, root?: string): string {
  const fm: Record<string, unknown> = {};
  if (patch.name !== undefined) {
    const name = patch.name.trim();
    if (!name) throw new VaultWriteError('The project name is empty.');
    fm.name = name;
  }
  if (patch.icon !== undefined) fm.icon = patch.icon.trim() || undefined;
  if (patch.color !== undefined) fm.color = patch.color.trim() || undefined;
  if (patch.repos !== undefined) {
    const repos = cleanRepos(patch.repos);
    if (root) assertReposOutsideVault(root, repos);
    fm.repos = repos;
  }
  if (patch.defaultProvider !== undefined) {
    if (!PROVIDER_IDS.includes(patch.defaultProvider)) {
      throw new VaultWriteError(`Unknown provider "${patch.defaultProvider}".`);
    }
    fm.defaultProvider = patch.defaultProvider;
  }
  if (patch.defaultModel !== undefined) fm.defaultModel = patch.defaultModel.trim() || undefined;
  const next = patchFrontMatter(textIn, fm, 'project.md');
  const parsed = parseProjectFile(next);
  if (!parsed.project) throw new VaultWriteError(`project.md would be invalid: ${parsed.warning}`);
  return next;
}

/**
 * Read-modify-write of `projects/<slug>/project.md` (S-07). Only the fields
 * in `patch` change; body, comments and unknown keys stay. The folder slug
 * stays too, whatever the new name. Single-file write: no vault lock.
 */
export async function updateProject(
  root: string,
  slug: string,
  patch: ProjectPatch,
  deps: VaultWriteDeps,
): Promise<{ file: string; changed: boolean }> {
  deps.writeLock.assertWritable();
  const file = path.join(projectDir(root, slug), 'project.md');
  let current: string;
  try {
    current = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new VaultWriteError(`The project file ${file} no longer exists.`);
    }
    throw err;
  }
  const next = patchProjectText(current, patch, root);
  if (next === current) return { file, changed: false };
  deps.writeLock.assertWritable();
  await atomicWrite(file, next, deps.atomic);
  return { file, changed: true };
}

function assertReposOutsideVault(root: string, repos: readonly string[]): void {
  for (const repo of repos) {
    // Same rule as the git-guard, checked before writing so the vault never
    // ends up listing a repo that contains it.
    if (isSameOrUnder(root, resolveVaultPath(repo))) {
      throw new VaultWriteError(`The vault ${root} is inside the repo ${repo}; pick a vault outside it.`);
    }
  }
}

function firstLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split(/\r?\n/, 1)[0] ?? msg;
}

function cleanRepos(repos: readonly string[] | undefined): string[] {
  return (repos ?? []).map((r) => r.trim()).filter((r) => r !== '');
}
