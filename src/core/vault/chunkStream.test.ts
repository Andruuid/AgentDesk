import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChunkStream, ChunkStreamError } from './chunkStream';
import { addContextBytes } from './contextRepo';
import { WriteLock } from './writeLock';

let tmp: string;
let itemDir: string;

function deps(): { writeLock: WriteLock } {
  const writeLock = new WriteLock();
  writeLock.unlock();
  return { writeLock };
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-chunks-'));
  itemDir = path.join(tmp, 'item');
  await fs.mkdir(itemDir);
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const bytes = (n: number, fill: number): Uint8Array => new Uint8Array(n).fill(fill);
const contextNames = async (): Promise<string[]> =>
  fs.readdir(path.join(itemDir, 'context')).catch(() => [] as string[]);

describe('ChunkStream', () => {
  it('yields chunks in order, acks each after it is written, and ends', async () => {
    const written: number[] = [];
    const s = new ChunkStream({ expectedBytes: 5, onWritten: (i) => written.push(i) });
    s.push(0, bytes(2, 1));
    s.push(1, bytes(3, 2));
    s.end(2);
    const got: number[] = [];
    for await (const c of s) got.push(...c);
    expect(got).toEqual([1, 1, 2, 2, 2]);
    expect(written).toEqual([0, 1]);
  });

  it('waits for chunks that arrive later', async () => {
    const s = new ChunkStream({ expectedBytes: 2 });
    const read = (async () => {
      const got: number[] = [];
      for await (const c of s) got.push(...c);
      return got;
    })();
    await Promise.resolve();
    s.push(0, bytes(1, 7));
    await new Promise((r) => setTimeout(r, 1));
    s.push(1, bytes(1, 8));
    s.end(2);
    expect(await read).toEqual([7, 8]);
  });

  it.each([
    ['out of order', (s: ChunkStream) => (s.push(1, bytes(1, 0)), s.end(1))],
    ['too many bytes', (s: ChunkStream) => s.push(0, bytes(9, 0))],
    ['wrong chunk count', (s: ChunkStream) => (s.push(0, bytes(4, 0)), s.end(3))],
    ['short of the declared size', (s: ChunkStream) => (s.push(0, bytes(2, 0)), s.end(1))],
    ['abort', (s: ChunkStream) => (s.push(0, bytes(2, 0)), s.abort())],
  ])('fails on %s', async (_name, act) => {
    const s = new ChunkStream({ expectedBytes: 4 });
    act(s);
    await expect(
      (async () => {
        for await (const _ of s) void _;
      })(),
    ).rejects.toBeInstanceOf(ChunkStreamError);
    expect(s.closed).toBe(true);
  });

  it('fails when more chunks are queued than allowed', async () => {
    const s = new ChunkStream({ expectedBytes: 10, maxQueued: 2 });
    s.push(0, bytes(1, 0));
    s.push(1, bytes(1, 0));
    s.push(2, bytes(1, 0));
    await expect(s[Symbol.asyncIterator]().next()).rejects.toThrow(/in flight/);
  });
});

describe('ChunkStream with addContextBytes', () => {
  it('writes a complete file from 256 KB chunks (20 MB)', async () => {
    const size = 20 * 1024 * 1024;
    const chunk = 256 * 1024;
    // Same flow control as the webview: at most 4 chunks not yet acked.
    let acked = 0;
    let wake: (() => void) | undefined;
    const s = new ChunkStream({
      expectedBytes: size,
      onWritten: () => {
        acked++;
        wake?.();
      },
    });
    const added = addContextBytes(itemDir, 'big.bin', s, deps());
    for (let i = 0; i < size / chunk; i++) {
      while (i - acked >= 4) await new Promise<void>((r) => (wake = r));
      s.push(i, bytes(chunk, i % 256));
    }
    s.end(size / chunk);
    const a = await added;
    expect(a.name).toBe('big.bin');
    expect((await fs.stat(a.file)).size).toBe(size);
    expect(await contextNames()).toEqual(['big.bin']);
  });

  it('leaves nothing behind when the transfer is aborted halfway', async () => {
    const s = new ChunkStream({ expectedBytes: 1000 });
    const added = addContextBytes(itemDir, 'half.bin', s, deps());
    s.push(0, bytes(500, 1));
    await new Promise((r) => setTimeout(r, 5));
    s.abort('panel closed');
    await expect(added).rejects.toThrow('panel closed');
    expect(await contextNames()).toEqual([]);
  });
});
