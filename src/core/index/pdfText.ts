// Text of a PDF for the search index (S-33). Runs in the index worker only
// (performance rule 4); no vscode import.
//
// Engine: `pdfjs-dist` (pinned), its legacy build for Node, bundled into
// `dist/indexWorker.js` by esbuild (CJS). pdfjs's own worker is not used:
// its WorkerMessageHandler is imported here and handed to pdfjs as
// `globalThis.pdfjsWorker`, so the "fake worker" parses on this thread
// (which already is a worker thread) and nothing is loaded by URL at runtime.
// pdfjs v6 has no eval / `new Function` paths (the old `isEvalSupported`
// option is gone). No canvas: the optional `@napi-rs/canvas` is neither
// bundled nor shipped; pdfjs's `createRequire(import.meta.url)` probe for it
// fails in the bundle (esbuild turns `import.meta` into `{}`) and pdfjs only
// logs a warning, which rendering would need and text extraction does not.
// Fonts are never loaded (`disableFontFace`, no system fonts, no standard font
// data): text comes from the PDF's encodings / ToUnicode maps.
//
// Limits: at most `maxPages` pages and `timeoutMs` per file (load included);
// on either, what was read so far is returned as `partial`. A PDF without
// text (scanned) or one pdfjs cannot open is `none`: the caller indexes it by
// name only. Between pages the worker yields to its event loop, so search
// queries are answered while a long PDF is read.

import type * as PdfjsModule from 'pdfjs-dist/legacy/build/pdf.mjs';

export type PdfTextStatus = 'text' | 'partial' | 'none';

export interface PdfTextResult {
  readonly status: PdfTextStatus;
  /** Extracted text, pages separated by a blank line; '' when `none`. */
  readonly text: string;
  /** Pages in the document (0 when it could not be opened). */
  readonly pages: number;
  /** Pages read. */
  readonly read: number;
  /** Why extraction stopped early or found nothing: `timeout`, `pages`, `size`, `error: …`. */
  readonly reason?: string;
}

export interface PdfTextOptions {
  /** Per file, load included. Default 15 s. */
  readonly timeoutMs?: number;
  /** Default 300. */
  readonly maxPages?: number;
  /** Stop once this much text is collected. Default 1,000,000 (the index's row cap). */
  readonly maxChars?: number;
  /** Called between pages. Default: setImmediate. */
  readonly yield?: () => Promise<void>;
}

export const PDF_TIMEOUT_MS = 15_000;
export const PDF_MAX_PAGES = 300;
export const PDF_MAX_CHARS = 1_000_000;

type Pdfjs = typeof PdfjsModule;

let pdfjs: Promise<Pdfjs> | undefined;

/** Loads pdfjs once, on the first PDF (it is ~3.5 MB of code). */
function loadPdfjs(): Promise<Pdfjs> {
  pdfjs ??= (async () => {
    const worker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
    (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = { WorkerMessageHandler: worker.WorkerMessageHandler };
    // pdf.mjs warns on load that it cannot load canvas / polyfill DOMMatrix
    // (console.warn, before any verbosity can be set); text extraction needs
    // none of it.
    const warn = console.warn;
    console.warn = (...args: unknown[]) => {
      if (!(typeof args[0] === 'string' && args[0].startsWith('Warning: Cannot'))) warn(...args);
    };
    try {
      return await import('pdfjs-dist/legacy/build/pdf.mjs');
    } finally {
      console.warn = warn;
    }
  })().catch((err: unknown) => {
    pdfjs = undefined;
    throw err;
  });
  return pdfjs;
}

class Timeout extends Error {}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) return Promise.reject(new Timeout());
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Timeout()), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Joins pdfjs text items: items flow on, `hasEOL` ends a line. */
export function itemsText(items: readonly unknown[]): string {
  let out = '';
  for (const it of items) {
    const item = it as { str?: unknown; hasEOL?: unknown };
    if (typeof item.str === 'string') out += item.str;
    if (item.hasEOL === true) out += '\n';
  }
  return out;
}

/** Extracts the text of a PDF. Never throws for a bad PDF: that is `none` with the error as `reason`. */
export async function extractPdfText(data: Uint8Array, options: PdfTextOptions = {}): Promise<PdfTextResult> {
  const timeoutMs = options.timeoutMs ?? PDF_TIMEOUT_MS;
  const maxPages = options.maxPages ?? PDF_MAX_PAGES;
  const maxChars = options.maxChars ?? PDF_MAX_CHARS;
  const yieldNow = options.yield ?? (() => new Promise<void>((r) => setImmediate(r)));
  const deadline = Date.now() + timeoutMs;
  const left = (): number => deadline - Date.now();

  const lib = await loadPdfjs();
  const task = lib.getDocument({
    // A copy: pdfjs takes ownership of (and may detach) the buffer it gets.
    data: new Uint8Array(data),
    verbosity: 0,
    useSystemFonts: false,
    disableFontFace: true,
    useWorkerFetch: false,
    useWasm: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    stopAtErrors: false,
    enableXfa: false,
  });
  const parts: string[] = [];
  let chars = 0;
  let pages = 0;
  let read = 0;
  let reason: string | undefined;
  try {
    const doc = await within(task.promise, left());
    pages = doc.numPages;
    const last = Math.min(pages, maxPages);
    for (let n = 1; n <= last; n++) {
      if (left() <= 0) {
        reason = 'timeout';
        break;
      }
      const page = await within(doc.getPage(n), left());
      const content = await within(page.getTextContent(), left());
      page.cleanup();
      const text = itemsText(content.items).trim();
      read++;
      if (text) {
        parts.push(text);
        chars += text.length;
      }
      if (chars >= maxChars) {
        reason = 'size';
        break;
      }
      await yieldNow();
    }
    if (!reason && last < pages) reason = 'pages';
  } catch (err) {
    reason = err instanceof Timeout ? 'timeout' : `error: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    await task.destroy().catch(() => undefined);
  }
  const text = parts.join('\n\n');
  if (!text) return { status: 'none', text: '', pages, read, ...(reason ? { reason } : {}) };
  return {
    status: reason ? 'partial' : 'text',
    text: text.slice(0, maxChars),
    pages,
    read,
    ...(reason ? { reason } : {}),
  };
}
