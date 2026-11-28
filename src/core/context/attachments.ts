// Attachment blocks for `@file` and `#context` mentions (S-25). Pure: no fs,
// no vscode. The chat's mentions module (ui/chat/mentions.ts) reads at most
// ATTACHMENT_MAX_BYTES + 1 bytes of each mentioned file (after PathPolicy
// allowed it) and turns them into one block here:
//
//   Attached file: src/checkout.ts
//   ````ts
//   …content…
//   ````
//   (Truncated: only the first 100 KB of 240 KB are included.)
//
// The fence is longer than any backtick run in the content, so the file
// can't close it early. PDFs and other binaries are "not attachable yet"
// (PDF text comes with S-33); a file whose first bytes contain a NUL byte
// counts as binary whatever its extension.
//
// The transcript records only the attachment's `name` on the user turn
// (`@src/checkout.ts`, `#ticket.md`), never the content: the content is in
// the request only.

import type { Attachment } from '../../providers/types';

/** At most this much of one file goes into a request (100 KB). */
export const ATTACHMENT_MAX_BYTES = 100 * 1024;

export const NOT_ATTACHABLE_YET = 'not attachable yet';

export type MentionKind = 'file' | 'context';

/** Extensions never attached as text. */
const BINARY_EXTENSIONS = new Set(
  (
    'pdf png jpg jpeg gif bmp ico webp tif tiff psd heic avif svgz ' +
    'zip gz tgz bz2 xz 7z rar tar jar war ear apk ipa dmg iso ' +
    'exe dll so dylib bin obj o a lib pdb class wasm node pyc ' +
    'doc docx xls xlsx ppt pptx odt ods odp rtf msg eml ' +
    'mp3 mp4 m4a wav ogg flac avi mov mkv webm ' +
    'ttf otf woff woff2 eot sqlite db mdb'
  ).split(' '),
);

/** The name recorded on the transcript's user turn and shown on the chip. */
export function attachmentName(kind: MentionKind, relPath: string): string {
  return `${kind === 'context' ? '#' : '@'}${relPath.replace(/\\/g, '/')}`;
}

/** Why `fileName` can't be attached (by extension), or undefined when it can. */
export function notAttachableReason(fileName: string): string | undefined {
  const ext = extensionOf(fileName);
  if (ext === 'pdf') return `PDF: ${NOT_ATTACHABLE_YET}`;
  if (BINARY_EXTENSIONS.has(ext)) return `Binary file: ${NOT_ATTACHABLE_YET}`;
  return undefined;
}

/** A NUL byte in the first 8 KB means binary. */
export function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8192);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

export interface AttachmentInput {
  kind: MentionKind;
  /** Shown in the block and recorded: relative to the cwd (`@`) or to `context/` (`#`). */
  relPath: string;
  /** The first bytes of the file (at least ATTACHMENT_MAX_BYTES + 1 when it is bigger). */
  bytes: Uint8Array;
  /** The file's full size. */
  size: number;
  /** Absolute path (passed on to the provider). */
  path?: string;
}

export type BuiltAttachment =
  { ok: true; attachment: Attachment; truncated: boolean } | { ok: false; name: string; reason: string };

/** One attachment block, or why the file can't be attached. */
export function buildAttachment(input: AttachmentInput, max: number = ATTACHMENT_MAX_BYTES): BuiltAttachment {
  const name = attachmentName(input.kind, input.relPath);
  const label = input.relPath.replace(/\\/g, '/');
  const byName = notAttachableReason(label);
  if (byName) return { ok: false, name, reason: byName };
  if (looksBinary(input.bytes)) return { ok: false, name, reason: `Binary file: ${NOT_ATTACHABLE_YET}` };
  const truncated = input.size > max || input.bytes.length > max;
  let text = new TextDecoder('utf-8').decode(truncated ? input.bytes.subarray(0, max) : input.bytes);
  if (truncated) text = text.replace(/�$/, ''); // a character cut in half at the limit
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const fence = fenceFor(text);
  const lang = languageOf(label);
  const lines = [`Attached file: ${label}`, `${fence}${lang}`, text.endsWith('\n') ? text.slice(0, -1) : text, fence];
  if (truncated) {
    lines.push(`(Truncated: only the first ${formatKb(max)} of ${formatKb(input.size)} are included.)`);
  }
  return {
    ok: true,
    truncated,
    attachment: { name, text: lines.join('\n'), ...(input.path ? { path: input.path } : {}) },
  };
}

/** A backtick fence longer than any backtick run in `content` (at least 3). */
export function fenceFor(content: string): string {
  let longest = 0;
  for (const m of content.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return '`'.repeat(Math.max(3, longest + 1));
}

/** The prompt followed by the attachment blocks, as one request message. */
export function promptWithAttachments(prompt: string, attachments: readonly Attachment[] | undefined): string {
  if (!attachments?.length) return prompt;
  return [prompt, ...attachments.map((a) => a.text)].join('\n\n');
}

export function formatKb(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function extensionOf(name: string): string {
  const base = name.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** A fence info string from the extension (letters and digits only). */
function languageOf(name: string): string {
  const ext = extensionOf(name);
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}
