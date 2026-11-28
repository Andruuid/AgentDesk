import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { splitFrontMatter } from './frontMatter';
import {
  defaultVaultPath,
  listProjects,
  parseProjectFile,
  resolveVaultPath,
  vaultExists,
} from './vaultReader';

const SHOP = `---
name: Shop Backend
icon: package
color: orange
repos:
  - C:\\code\\shop-backend
defaultProvider: copilot
---
# Notes

Hand-written body.
`;

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-vault-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function writeProject(slug: string, text: string): Promise<void> {
  const dir = path.join(root, 'projects', slug);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'project.md'), text, 'utf8');
}

describe('listProjects', () => {
  it('lists one entry per projects/*/project.md with its name', async () => {
    await writeProject('shop-backend', SHOP);
    await writeProject('invoice', '---\nname: Invoice Service\n---\n');
    await fs.mkdir(path.join(root, 'projects', 'no-project-file'), { recursive: true });

    const projects = await listProjects(root);

    expect(projects.map((p) => [p.slug, p.name, p.warning])).toEqual([
      ['invoice', 'Invoice Service', undefined],
      ['shop-backend', 'Shop Backend', undefined],
    ]);
    expect(projects[1]?.project).toMatchObject({
      icon: 'package',
      color: 'orange',
      repos: ['C:\\code\\shop-backend'],
      defaultProvider: 'copilot',
    });
  });

  it('shows an invalid project by folder name with a warning and still loads the others', async () => {
    await writeProject('broken', '---\nname: [unclosed\n---\n');
    await writeProject('shop-backend', SHOP);

    const projects = await listProjects(root);

    const broken = projects.find((p) => p.slug === 'broken');
    expect(broken?.name).toBe('broken');
    expect(broken?.project).toBeUndefined();
    expect(broken?.warning).toMatch(/invalid YAML/);
    expect(projects.find((p) => p.slug === 'shop-backend')?.name).toBe('Shop Backend');
  });

  it('returns an empty list when projects/ does not exist', async () => {
    expect(await listProjects(root)).toEqual([]);
  });

  it('does not create the vault when it is missing', async () => {
    const missing = path.join(root, 'nope');
    expect(await vaultExists(missing)).toBe(false);
    expect(await listProjects(missing)).toEqual([]);
    expect(await vaultExists(missing)).toBe(false);
  });
});

describe('parseProjectFile', () => {
  it('parses CRLF exactly like LF', () => {
    const crlf = SHOP.replace(/\n/g, '\r\n');
    expect(parseProjectFile(crlf)).toEqual(parseProjectFile(SHOP));
    expect(parseProjectFile(SHOP).project?.name).toBe('Shop Backend');
  });

  it('warns on schema errors and missing front-matter', () => {
    expect(parseProjectFile('---\nicon: x\n---\n').warning).toMatch(/invalid front-matter/);
    expect(parseProjectFile('---\nname: X\ndefaultProvider: gpt\n---\n').warning).toMatch(/defaultProvider/);
    expect(parseProjectFile('# just a body\n').warning).toBe('no front-matter');
  });

  it('keeps unknown keys from hand edits', () => {
    expect(parseProjectFile('---\nname: X\nmine: 1\n---\n').project).toMatchObject({ name: 'X', mine: 1 });
  });
});

describe('splitFrontMatter', () => {
  it('returns the body byte-for-byte, including CRLF and a missing final newline', () => {
    const text = '---\r\nname: X\r\n---\r\nline 1\r\n\r\nline 2  ';
    const split = splitFrontMatter(text);
    expect(split.frontMatter).toBe('name: X\n');
    expect(split.body).toBe('line 1\r\n\r\nline 2  ');
    expect(split.eol).toBe('\r\n');
  });

  it('handles a BOM, an empty block and a body that contains ---', () => {
    const split = splitFrontMatter('\uFEFF---\n---\nbody\n---\nmore\n');
    expect(split.bom).toBe(true);
    expect(split.frontMatter).toBe('');
    expect(split.body).toBe('body\n---\nmore\n');
  });

  it('treats an unterminated fence as body only', () => {
    expect(splitFrontMatter('---\nname: X\n').frontMatter).toBeUndefined();
  });
});

describe('vault path', () => {
  it('defaults per platform and expands ~', () => {
    expect(defaultVaultPath('win32', 'C:\\Users\\me')).toBe('C:\\AgentDeskVault');
    expect(resolveVaultPath('', 'linux', '/home/me')).toBe(path.join('/home/me', 'AgentDeskVault'));
    expect(resolveVaultPath('  ', 'win32', 'C:\\Users\\me')).toBe('C:\\AgentDeskVault');
    expect(resolveVaultPath('~/v', 'darwin', '/Users/me')).toBe(path.join('/Users/me', 'v'));
    expect(resolveVaultPath('D:\\Vault', 'win32', 'C:\\Users\\me')).toBe('D:\\Vault');
  });
});
