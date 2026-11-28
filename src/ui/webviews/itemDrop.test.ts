import { describe, expect, it, vi } from 'vitest';
import type { ItemHostToWebview } from '../../shared/protocol/item';
import { ItemDropReceiver } from './itemDrop';

function setup(accept: boolean[]) {
  const posted: ItemHostToWebview[] = [];
  const written: { name: string; bytes: number[] }[] = [];
  const failed: string[] = [];
  const actions = {
    acceptDrops: vi.fn(async () => accept),
    addBytes: vi.fn(async (_id: string, name: string, chunks: AsyncIterable<Uint8Array>) => {
      const bytes: number[] = [];
      try {
        for await (const c of chunks) bytes.push(...c);
      } catch (err) {
        failed.push(`${name}: ${(err as Error).message}`);
        return undefined;
      }
      written.push({ name, bytes });
      return name;
    }),
  };
  const r = new ItemDropReceiver({ itemId: 'shop/a', actions, post: (m) => posted.push(m), log: { warn: () => {} } });
  return { r, posted, written, failed };
}

const b64 = (bytes: number[]): string => Buffer.from(bytes).toString('base64');
const tick = (): Promise<void> => new Promise((res) => setTimeout(res, 0));

describe('ItemDropReceiver', () => {
  it('accepts, acks written chunks, writes the file and reports done', async () => {
    const { r, posted, written } = setup([true, false]);
    await r.files([
      { transferId: 't1', name: 'spec.pdf', size: 3 },
      { transferId: 't2', name: 'huge.iso', size: 9 },
    ]);
    expect(posted).toEqual([
      { type: 'dropAccept', transferId: 't1' },
      { type: 'dropDone', transferId: 't2', ok: false },
    ]);
    r.chunk('t1', 0, b64([1, 2]));
    r.chunk('t1', 1, b64([3]));
    r.end('t1', 2);
    await vi.waitFor(() => expect(posted).toHaveLength(5));
    expect(written).toEqual([{ name: 'spec.pdf', bytes: [1, 2, 3] }]);
    expect(posted.slice(2)).toEqual([
      { type: 'dropAck', transferId: 't1', index: 0 },
      { type: 'dropAck', transferId: 't1', index: 1 },
      { type: 'dropDone', transferId: 't1', ok: true, name: 'spec.pdf' },
    ]);
  });

  it('discards a transfer when the panel is hidden or closed', async () => {
    const { r, posted, written, failed } = setup([true]);
    await r.files([{ transferId: 't1', name: 'a.bin', size: 10 }]);
    r.chunk('t1', 0, b64([1, 2, 3]));
    await tick();
    r.abortAll('the panel was hidden');
    await vi.waitFor(() => expect(posted.at(-1)).toEqual({ type: 'dropDone', transferId: 't1', ok: false }));
    expect(written).toEqual([]);
    expect(failed).toEqual(['a.bin: the panel was hidden']);
    r.chunk('t1', 1, b64([4])); // late chunks are ignored
  });
});
