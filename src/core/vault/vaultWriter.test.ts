import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SharedLock } from './sharedLock';
import { slugify } from './slug';
import { DEFAULT_PHASES, parseVaultConfig, readVaultConfig } from './vaultConfig';
import { listProjects, parseProjectFile } from './vaultReader';
import {
  ProjectExistsError,
  VaultWriteError,
  createProject,
  patchFrontMatter,
  patchProjectText,
  updateProject,
  updateVaultConfig,
  type VaultWriteDeps,
} from './vaultWriter';
import { VaultLockedError, WriteLock } from './writeLock';

let tmp: string;
let root: string;
let lockFile: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-writer-'));
  root = path.join(tmp, 'vault');
  lockFile = path.join(tmp, 'globalStorage', 'runtime', 'vault.lock');
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function deps(options: { locked?: boolean; pid?: number } = {}): VaultWriteDeps {
  const writeLock = new WriteLock();
  if (!options.locked) writeLock.unlock();
  return { writeLock, vaultLock: new SharedLock(lockFile, { pid: options.pid, pollMs: 2 }) };
}

const SHOP = {
  name: 'Shop Backend',
  icon: 'package',
  color: 'orange',
  repos: ['C:\\code\\shop-backend'],
  defaultProvider: 'copilot',
} as const;

describe('createProject', () => {
  it('writes project.md with the front-matter and agentdesk.json v1 on the first write', async () => {
    const created = await createProject(root, SHOP, deps());

    expect(created.slug).toBe('shop-backend');
    const projects = await listProjects(root);
    expect(projects).toHaveLength(1);
    expect(projects[0]?.warning).toBeUndefined();
    expect(projects[0]?.project).toMatchObject({ ...SHOP, repos: [...SHOP.repos] });

    const config = JSON.parse(await fs.readFile(path.join(root, 'agentdesk.json'), 'utf8'));
    expect(config).toEqual({ schemaVersion: 1, labels: [], phases: DEFAULT_PHASES });
    expect(config.phases.map((p: { name: string }) => p.name)).toEqual([
      'New',
      'Analysis',
      'Implementation',
      'Review',
      'Bugfix',
      'Done',
    ]);
    expect((await fs.readdir(created.dir)).sort()).toEqual(['project.md']);
    expect((await fs.readdir(root)).sort()).toEqual(['agentdesk.json', 'projects']);
  });

  it('does not rewrite an existing agentdesk.json', async () => {
    await fs.mkdir(root, { recursive: true });
    const text = '{"schemaVersion":1,"labels":[{"name":"urgent"}],"mine":true}';
    await fs.writeFile(path.join(root, 'agentdesk.json'), text);
    await createProject(root, { name: 'Invoice' }, deps());
    expect(await fs.readFile(path.join(root, 'agentdesk.json'), 'utf8')).toBe(text);
  });

  it('writes nothing when the vault is write-locked', async () => {
    await expect(createProject(root, SHOP, deps({ locked: true }))).rejects.toBeInstanceOf(VaultLockedError);
    await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses an existing project folder, an empty slug and a repo that contains the vault', async () => {
    await createProject(root, SHOP, deps());
    await expect(createProject(root, { name: 'shop backend!' }, deps())).rejects.toBeInstanceOf(ProjectExistsError);
    await expect(createProject(root, { name: '!!!' }, deps())).rejects.toThrow(/no letters or digits/);
    await expect(createProject(root, { name: 'Outer', repos: [tmp] }, deps())).rejects.toThrow(/inside the repo/);
    expect((await listProjects(root)).map((p) => p.slug)).toEqual(['shop-backend']);
  });
});

describe('updateVaultConfig', () => {
  it('keeps both windows’ changes when they update concurrently', async () => {
    const a = deps({ pid: 1 });
    const b = deps({ pid: 2 });
    await Promise.all([
      updateVaultConfig(root, (c) => void c.labels.push({ name: 'from-a' }), a),
      updateVaultConfig(root, (c) => void c.labels.push({ name: 'from-b' }), b),
    ]);
    const read = await readVaultConfig(root);
    expect(read.config?.labels.map((l) => l.name).sort()).toEqual(['from-a', 'from-b']);
  });

  it('keeps unknown fields and refuses to overwrite an invalid file', async () => {
    await fs.mkdir(root, { recursive: true });
    const file = path.join(root, 'agentdesk.json');
    await fs.writeFile(file, '{"schemaVersion":2,"future":{"x":1}}');
    const next = await updateVaultConfig(root, (c) => void c.labels.push({ name: 'l' }), deps());
    expect(next).toMatchObject({ schemaVersion: 2, future: { x: 1 }, labels: [{ name: 'l' }] });
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({ future: { x: 1 } });

    await fs.writeFile(file, '{ broken');
    await expect(updateVaultConfig(root, () => undefined, deps())).rejects.toThrow(/invalid JSON/);
    expect(await fs.readFile(file, 'utf8')).toBe('{ broken');
  });
});

describe('vault config reader', () => {
  it('fills defaults for a missing file and an older file', async () => {
    expect(await readVaultConfig(root)).toMatchObject({ exists: false, config: { schemaVersion: 1, labels: [] } });
    expect(parseVaultConfig('{}').config?.phases).toEqual(DEFAULT_PHASES);
    expect(parseVaultConfig('[]').warning).toMatch(/not an object/);
  });
});

describe('slugify', () => {
  it('makes simple Windows-safe folder names', () => {
    expect(slugify('Shop Backend')).toBe('shop-backend');
    expect(slugify('  Café / Über: API?  ')).toBe('cafe-uber-api');
    expect(slugify('CON')).toBe('con-project');
    expect(slugify('***')).toBe('');
    expect(slugify('a'.repeat(80))).toHaveLength(60);
  });
});

describe('updateProject (S-07)', () => {
  const HAND = [
    '---',
    '# hand-written comment',
    'name: Shop Backend',
    'icon: package',
    'color: orange',
    'repos:',
    '  - C:\\code\\shop',
    'defaultProvider: copilot',
    'owner: team-a # unknown key',
    '---',
    '',
    '# Notes',
    '',
    'Hand-written body  with trailing spaces   ',
    '--- not a fence',
    '',
  ];

  async function writeHand(eol: '\n' | '\r\n'): Promise<string> {
    const dir = path.join(root, 'projects', 'shop-backend');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'project.md');
    await fs.writeFile(file, HAND.join(eol));
    return file;
  }

  function bodyOf(text: string, eol: string): string {
    const marker = `${eol}---${eol}`;
    return text.slice(text.indexOf(marker) + marker.length);
  }

  it.each(['\n', '\r\n'] as const)('keeps the body, comments and unknown keys byte-for-byte (eol %j)', async (eol) => {
    const file = await writeHand(eol);
    const before = await fs.readFile(file, 'utf8');
    const result = await updateProject(
      root,
      'shop-backend',
      {
        name: 'Shop API',
        icon: '🛒',
        color: 'teal',
        repos: ['C:\\code\\shop', ' D:\\api '],
        defaultProvider: 'claude-code',
      },
      deps(),
    );
    expect(result.changed).toBe(true);
    const after = await fs.readFile(file, 'utf8');
    expect(bodyOf(after, eol)).toBe(bodyOf(before, eol));
    expect(after).toContain('# hand-written comment');
    expect(after).toContain('owner: team-a # unknown key');
    if (eol === '\r\n') expect(after.replace(/\r\n/g, '')).not.toContain('\n');

    const [project] = await listProjects(root);
    expect(project?.slug).toBe('shop-backend');
    expect(project?.project).toMatchObject({
      name: 'Shop API',
      icon: '🛒',
      color: 'teal',
      repos: ['C:\\code\\shop', 'D:\\api'],
      defaultProvider: 'claude-code',
      owner: 'team-a',
    });
  });

  it('keeps the folder slug when the name changes', async () => {
    await createProject(root, SHOP, deps());
    await updateProject(root, 'shop-backend', { name: 'Totally Different' }, deps());
    expect(await fs.readdir(path.join(root, 'projects'))).toEqual(['shop-backend']);
    expect((await listProjects(root))[0]).toMatchObject({ slug: 'shop-backend', name: 'Totally Different' });
  });

  it('changes only patched fields; empty icon/color removes them; same values write nothing', async () => {
    await createProject(root, SHOP, deps());
    await updateProject(root, 'shop-backend', { icon: '', color: '' }, deps());
    const [p] = await listProjects(root);
    expect(p?.project?.icon).toBeUndefined();
    expect(p?.project?.color).toBeUndefined();
    expect(p?.project?.repos).toEqual([...SHOP.repos]);
    expect((await updateProject(root, 'shop-backend', { name: 'Shop Backend' }, deps())).changed).toBe(false);
  });

  it('refuses a locked vault, an empty name, a repo containing the vault and broken YAML', async () => {
    const file = await writeHand('\n');
    await expect(updateProject(root, 'shop-backend', { name: 'x' }, deps({ locked: true }))).rejects.toBeInstanceOf(
      VaultLockedError,
    );
    await expect(updateProject(root, 'shop-backend', { name: '  ' }, deps())).rejects.toBeInstanceOf(VaultWriteError);
    await expect(updateProject(root, 'shop-backend', { repos: [tmp] }, deps())).rejects.toThrow(/inside the repo/);
    await expect(updateProject(root, 'nope', { name: 'x' }, deps())).rejects.toThrow(/no longer exists/);
    await fs.writeFile(file, '---\nname: [broken\n---\nbody');
    await expect(updateProject(root, 'shop-backend', { name: 'x' }, deps())).rejects.toThrow(/invalid YAML/);
    expect(await fs.readFile(file, 'utf8')).toBe('---\nname: [broken\n---\nbody');
  });

  it('patchFrontMatter keeps a BOM and adds front-matter to a file without one', () => {
    expect(patchFrontMatter('\uFEFF---\na: 1\n---\nbody', { b: 2 })).toBe('\uFEFF---\na: 1\nb: 2\n---\nbody');
    expect(patchFrontMatter('just body\n', { name: 'X' })).toBe('---\nname: X\n---\njust body\n');
    expect(() => patchProjectText('---\nname: A\n---\n', { defaultProvider: 'nope' as never })).toThrow(/provider/);
  });

  it('sets and removes defaultModel (S-20); readers tolerate its absence and odd values', () => {
    const set = patchProjectText('---\nname: A\n---\nnotes\n', { defaultModel: ' gpt-4o ' });
    expect(set).toBe('---\nname: A\ndefaultModel: gpt-4o\n---\nnotes\n');
    expect(parseProjectFile(set).project?.defaultModel).toBe('gpt-4o');
    expect(patchProjectText(set, { defaultModel: '' })).toBe('---\nname: A\n---\nnotes\n');
    expect(parseProjectFile('---\nname: A\n---\n').project?.defaultModel).toBeUndefined();
    expect(parseProjectFile('---\nname: A\ndefaultModel: [1]\n---\n').project?.defaultModel).toBeUndefined();
  });
});
