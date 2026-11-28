import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SharedLock } from './sharedLock';
import { slugify } from './slug';
import { DEFAULT_PHASES, parseVaultConfig, readVaultConfig } from './vaultConfig';
import { listProjects } from './vaultReader';
import { ProjectExistsError, createProject, updateVaultConfig, type VaultWriteDeps } from './vaultWriter';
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
