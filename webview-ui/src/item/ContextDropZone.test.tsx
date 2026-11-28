import { act } from 'react';
import { type Root, createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DROP_CHUNK_BYTES,
  DROP_WINDOW,
  type ItemHostToWebview,
  type ItemWebviewToHost,
} from '../../../src/shared/protocol/item';
import { ContextDropZone, DropUploader, droppedUris, parseUriList } from './ContextDropZone';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let posted: ItemWebviewToHost[];
let reply: (m: ItemWebviewToHost) => ItemHostToWebview[];

function hostSays(msg: ItemHostToWebview): void {
  window.dispatchEvent(new MessageEvent('message', { data: msg }));
}

/** A host that accepts, acks every chunk and finishes on dropEnd. */
const acceptingHost =
  (savedAs = (name: string) => name) =>
  (m: ItemWebviewToHost): ItemHostToWebview[] => {
    if (m.type === 'dropFiles') return m.files.map((f) => ({ type: 'dropAccept', transferId: f.transferId }));
    if (m.type === 'dropChunk') return [{ type: 'dropAck', transferId: m.transferId, index: m.index }];
    if (m.type === 'dropEnd') return [{ type: 'dropDone', transferId: m.transferId, ok: true, name: savedAs('x') }];
    return [];
  };

function fakeDataTransfer(o: { types?: string[]; data?: Record<string, string>; files?: File[] }): DataTransfer {
  return {
    types: o.types ?? Object.keys(o.data ?? {}).concat(o.files?.length ? ['Files'] : []),
    getData: (t: string) => o.data?.[t] ?? '',
    files: o.files ?? [],
    dropEffect: 'none',
  } as unknown as DataTransfer;
}

function drag(type: 'dragenter' | 'dragover' | 'dragleave' | 'drop', dt: DataTransfer): void {
  const target = container.querySelector('.inner')!;
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'dataTransfer', { value: dt });
  act(() => {
    target.dispatchEvent(e);
  });
}

beforeEach(() => {
  posted = [];
  reply = () => [];
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  const post = (m: ItemWebviewToHost): void => {
    posted.push(m);
    const answers = reply(m);
    if (answers.length) setTimeout(() => answers.forEach(hostSays), 0);
  };
  act(() =>
    root.render(
      <ContextDropZone post={post}>
        <div className="inner">panel</div>
      </ContextDropZone>,
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('ContextDropZone', () => {
  it('shows "Hold Shift to drop" while a file drag hovers, and hides it on leave', () => {
    const dt = fakeDataTransfer({ types: ['Files'] });
    drag('dragenter', dt);
    expect(container.textContent).toContain('Hold Shift to drop');
    drag('dragleave', dt);
    expect(container.textContent).not.toContain('Hold Shift to drop');
  });

  it('ignores drags that carry no files (e.g. selected text)', () => {
    drag('dragenter', fakeDataTransfer({ types: ['text/plain'] }));
    expect(container.textContent).not.toContain('Hold Shift to drop');
  });

  it("sends the URIs of a drop from VS Code's Explorer", () => {
    const uris = 'file:///c%3A/repo/docs/spec.md\r\nfile:///c%3A/repo/b.txt';
    const dt = fakeDataTransfer({ data: { 'application/vnd.code.uri-list': uris } });
    drag('dragenter', dt);
    drag('drop', dt);
    expect(posted).toEqual([{ type: 'dropUris', uris: ['file:///c%3A/repo/docs/spec.md', 'file:///c%3A/repo/b.txt'] }]);
    expect(container.textContent).not.toContain('Hold Shift to drop');
  });

  it('streams a dropped OS file in ordered chunks with a final end', async () => {
    reply = acceptingHost();
    const size = DROP_CHUNK_BYTES * 2 + 10;
    const bytes = new Uint8Array(size).map((_, i) => i % 251);
    const file = new File([bytes], 'spec.pdf');
    drag('drop', fakeDataTransfer({ files: [file] }));
    await vi.waitFor(() => expect(posted.at(-1)?.type).toBe('dropEnd'));
    const [begin, ...rest] = posted;
    expect(begin).toMatchObject({ type: 'dropFiles', files: [{ name: 'spec.pdf', size }] });
    const id = begin!.type === 'dropFiles' ? begin!.files[0]!.transferId : '';
    const chunks = rest.filter((m) => m.type === 'dropChunk');
    expect(chunks.map((c) => c.index)).toEqual([0, 1, 2]);
    expect(chunks.every((c) => c.transferId === id)).toBe(true);
    const received = chunks.flatMap((c) => [...Uint8Array.from(atob(c.data), (ch) => ch.charCodeAt(0))]);
    expect(received).toEqual([...bytes]);
    expect(posted.at(-1)).toEqual({ type: 'dropEnd', transferId: id, count: 3 });
  });
});

describe('DropUploader', () => {
  it('keeps at most DROP_WINDOW chunks ahead of the acks', async () => {
    const sent: ItemWebviewToHost[] = [];
    const up = new DropUploader((m) => sent.push(m));
    const file = new File([new Uint8Array(DROP_CHUNK_BYTES * (DROP_WINDOW + 3))], 'big.bin');
    const done = up.upload([file]);
    const id = (sent[0] as Extract<ItemWebviewToHost, { type: 'dropFiles' }>).files[0]!.transferId;
    up.receive({ type: 'dropAccept', transferId: id });
    await vi.waitFor(() => expect(sent.filter((m) => m.type === 'dropChunk')).toHaveLength(DROP_WINDOW));
    await new Promise((r) => setTimeout(r, 10));
    expect(sent.filter((m) => m.type === 'dropChunk')).toHaveLength(DROP_WINDOW); // waiting for an ack
    for (let i = 0; i < DROP_WINDOW + 3; i++) up.receive({ type: 'dropAck', transferId: id, index: i });
    await vi.waitFor(() => expect(sent.at(-1)?.type).toBe('dropEnd'));
    up.receive({ type: 'dropDone', transferId: id, ok: true, name: 'big.bin' });
    expect(await done).toEqual(['big.bin']);
  });

  it('sends nothing for a refused file and stops when the host ends a transfer early', async () => {
    const sent: ItemWebviewToHost[] = [];
    const up = new DropUploader((m) => sent.push(m));
    const files = [new File([new Uint8Array(10)], 'huge.iso'), new File([new Uint8Array(DROP_CHUNK_BYTES * 9)], 'b')];
    const done = up.upload(files);
    const [a, b] = (sent[0] as Extract<ItemWebviewToHost, { type: 'dropFiles' }>).files.map((f) => f.transferId);
    up.receive({ type: 'dropDone', transferId: a!, ok: false });
    up.receive({ type: 'dropAccept', transferId: b! });
    await vi.waitFor(() => expect(sent.filter((m) => m.type === 'dropChunk').length).toBeGreaterThan(0));
    up.receive({ type: 'dropDone', transferId: b!, ok: false }); // e.g. the vault became read-only
    expect(await done).toEqual([]);
    expect(sent.some((m) => m.type === 'dropChunk' && m.transferId === a)).toBe(false);
    expect(sent.some((m) => m.type === 'dropEnd')).toBe(false);
  });
});

describe('uri lists', () => {
  it('parses text/uri-list with comments and CRLF', () => {
    expect(parseUriList('# comment\r\nfile:///a\r\n\r\nfile:///b\n')).toEqual(['file:///a', 'file:///b']);
  });
  it("falls back to text/uri-list and VS Code's resourceurls", () => {
    expect(droppedUris(fakeDataTransfer({ data: { 'text/uri-list': 'file:///x' } }))).toEqual(['file:///x']);
    expect(droppedUris(fakeDataTransfer({ data: { resourceurls: '["file:///y"]' } }))).toEqual(['file:///y']);
    expect(droppedUris(fakeDataTransfer({ data: { resourceurls: 'not json' } }))).toEqual([]);
  });
});
