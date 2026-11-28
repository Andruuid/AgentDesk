import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PENDING_OPEN_TTL_MS, pendingOpenFile, takePendingOpen, writePendingOpen } from './pendingOpen';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-pending-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const folder = path.join(os.tmpdir(), 'wt', 'SHOP-482');

describe('pending open', () => {
  it('is taken once by the window with the matching folder', async () => {
    await writePendingOpen(dir, { folder, itemId: 'shop/SHOP-482', sessionFile: 's.md' }, 1000);
    expect(await takePendingOpen(dir, [path.join(os.tmpdir(), 'other')], 1000)).toBeUndefined();
    const other = process.platform === 'linux' ? folder : folder.toUpperCase();
    expect(await takePendingOpen(dir, [other + path.sep], 2000)).toEqual({
      folder,
      itemId: 'shop/SHOP-482',
      sessionFile: 's.md',
      expires: 1000 + PENDING_OPEN_TTL_MS,
    });
    expect(await takePendingOpen(dir, [folder], 2000)).toBeUndefined();
  });

  it('ignores and deletes an expired or invalid note', async () => {
    await writePendingOpen(dir, { folder, itemId: 'shop/x' }, 0);
    expect(await takePendingOpen(dir, [folder], PENDING_OPEN_TTL_MS + 1)).toBeUndefined();
    await expect(fs.stat(pendingOpenFile(dir, folder))).rejects.toThrow();

    await fs.writeFile(pendingOpenFile(dir, folder), '{not json');
    expect(await takePendingOpen(dir, [folder])).toBeUndefined();
    await expect(fs.stat(pendingOpenFile(dir, folder))).rejects.toThrow();
  });
});
