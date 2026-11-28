import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_MAX_BYTES,
  attachmentName,
  buildAttachment,
  fenceFor,
  looksBinary,
  notAttachableReason,
  promptWithAttachments,
} from './attachments';
import { rankMentions } from './mentionSearch';

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('buildAttachment', () => {
  it('builds a path label and fenced content', () => {
    const r = buildAttachment({
      kind: 'file',
      relPath: 'src/checkout.ts',
      bytes: bytes('export const x = 1;\n'),
      size: 20,
    });
    expect(r).toEqual({
      ok: true,
      truncated: false,
      attachment: { name: '@src/checkout.ts', text: 'Attached file: src/checkout.ts\n```ts\nexport const x = 1;\n```' },
    });
  });

  it('uses a fence longer than any backtick run in the content', () => {
    const content = 'a ```` b\n```js\n```';
    expect(fenceFor(content)).toBe('`````');
    const r = buildAttachment({ kind: 'context', relPath: 'notes.md', bytes: bytes(content), size: content.length });
    if (!r.ok) throw new Error('expected ok');
    expect(r.attachment.name).toBe('#notes.md');
    expect(r.attachment.text.split('\n')[1]).toBe('`````md');
    expect(r.attachment.text.endsWith('\n`````')).toBe(true);
  });

  it('cuts a file over 100 KB and says so', () => {
    const big = 'x'.repeat(ATTACHMENT_MAX_BYTES + 2048);
    const r = buildAttachment({
      kind: 'file',
      relPath: 'big.txt',
      bytes: bytes(big).subarray(0, ATTACHMENT_MAX_BYTES + 1),
      size: big.length,
    });
    if (!r.ok) throw new Error('expected ok');
    expect(r.truncated).toBe(true);
    const text = r.attachment.text;
    expect(text.includes('x'.repeat(ATTACHMENT_MAX_BYTES))).toBe(true);
    expect(text.includes('x'.repeat(ATTACHMENT_MAX_BYTES + 1))).toBe(false);
    expect(text.endsWith('\n```\n(Truncated: only the first 100 KB of 102 KB are included.)')).toBe(true);
  });

  it('drops a character cut in half at the limit', () => {
    const r = buildAttachment({ kind: 'file', relPath: 'u.txt', bytes: bytes('aé'), size: 3 }, 2);
    if (!r.ok) throw new Error('expected ok');
    expect(r.attachment.text).toContain('```txt\na\n```');
  });

  it('marks PDFs and binaries as not attachable yet', () => {
    expect(notAttachableReason('spec.PDF')).toBe('PDF: not attachable yet');
    expect(notAttachableReason('logo.png')).toBe('Binary file: not attachable yet');
    expect(notAttachableReason('ticket.md')).toBeUndefined();
    expect(buildAttachment({ kind: 'context', relPath: 'spec.pdf', bytes: bytes('%PDF'), size: 4 })).toEqual({
      ok: false,
      name: '#spec.pdf',
      reason: 'PDF: not attachable yet',
    });
    expect(looksBinary(new Uint8Array([65, 0, 66]))).toBe(true);
    expect(buildAttachment({ kind: 'file', relPath: 'data.txt', bytes: new Uint8Array([1, 0]), size: 2 }).ok).toBe(
      false,
    );
  });

  it('names mentions with forward slashes', () => {
    expect(attachmentName('file', 'src\\a.ts')).toBe('@src/a.ts');
    expect(attachmentName('context', 'ticket.md')).toBe('#ticket.md');
  });

  it('puts the blocks after the prompt', () => {
    expect(promptWithAttachments('hi', [])).toBe('hi');
    expect(
      promptWithAttachments('hi', [
        { name: '@a', text: 'A' },
        { name: '@b', text: 'B' },
      ]),
    ).toBe('hi\n\nA\n\nB');
  });
});

describe('rankMentions', () => {
  const files = [
    'docs/checkout-notes.md',
    'src/checkout.ts',
    'src/cart/checkoutButton.tsx',
    'src/payments/check.ts',
    'README.md',
  ];

  it('suggests src/checkout.ts for "chec", file-name prefixes first', () => {
    const r = rankMentions(files, 'chec');
    expect(r.slice(0, 3)).toEqual(['src/checkout.ts', 'src/payments/check.ts', 'docs/checkout-notes.md']);
    expect(r).not.toContain('README.md');
  });

  it('matches folders and characters in order, case-insensitively', () => {
    expect(rankMentions(files, 'CART/')).toEqual(['src/cart/checkoutButton.tsx']);
    expect(rankMentions(files, 'scts')).toContain('src/checkout.ts');
  });

  it('lists the shortest paths for an empty query, capped', () => {
    expect(rankMentions(files, '', 2)).toEqual(['README.md', 'src/checkout.ts']);
  });
});
