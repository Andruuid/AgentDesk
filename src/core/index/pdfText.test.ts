import { promises as fs, readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FtsStore, INDEX_FILE_NAME } from './ftsStore';
import { contextTextKind, MAX_PDF_BYTES } from './indexDocuments';
import { IndexUpdater } from './indexUpdater';
import { extractPdfText, itemsText } from './pdfText';

const FIXTURES = path.resolve(__dirname, '../../../test/fixtures');
const fixture = (name: string): Buffer => readFileSync(path.join(FIXTURES, name));

/** A minimal PDF, one Helvetica text line per page; `null` = a page with only a filled rectangle. */
function makePdf(pages: readonly (string | null)[]): Buffer {
  const objs: string[] = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  pages.forEach((text, i) => {
    const id = pageIds[i]!;
    const content = text === null ? '0 0 1 rg 100 100 200 200 re f' : `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    const res = text === null ? '<< >>' : '<< /Font << /F1 3 0 R >> >>';
    objs[id] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources ${res} /Contents ${id + 1} 0 R >>`;
    objs[id + 1] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = out.length;
    out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
  }
  const xref = out.length;
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const manyPages = (n: number): Buffer => makePdf(Array.from({ length: n }, (_, i) => `Page ${i + 1} of the ledger`));

describe('extractPdfText', () => {
  it('extracts the text of a text PDF (AC1)', async () => {
    const r = await extractPdfText(fixture('sample.pdf'));
    expect(r.status).toBe('text');
    expect(r.pages).toBe(2);
    expect(r.text).toContain('minimum order value');
    expect(r.text).toContain('five working days');
  });

  it('returns none for a PDF without text and for a broken file, without throwing (AC2)', async () => {
    expect(await extractPdfText(fixture('no-text.pdf'))).toMatchObject({ status: 'none', text: '', pages: 1, read: 1 });
    const broken = await extractPdfText(Buffer.from('%PDF-1.4 not really'));
    expect(broken.status).toBe('none');
    expect(broken.reason).toMatch(/^error/);
  });

  it('reads a 200-page PDF page by page, yielding between pages (AC3)', async () => {
    let yields = 0;
    const r = await extractPdfText(manyPages(200), {
      yield: async () => {
        yields++;
      },
    });
    expect(r).toMatchObject({ status: 'text', pages: 200, read: 200 });
    expect(r.text).toContain('Page 200 of the ledger');
    expect(yields).toBe(200);
  });

  it('caps pages and time: what was read is kept as partial (AC3)', async () => {
    const capped = await extractPdfText(manyPages(20), { maxPages: 5 });
    expect(capped).toMatchObject({ status: 'partial', read: 5, pages: 20, reason: 'pages' });
    expect(capped.text).toContain('Page 5 ');
    expect(capped.text).not.toContain('Page 6 ');

    const slow = await extractPdfText(manyPages(50), {
      timeoutMs: 300,
      yield: () => new Promise((r) => setTimeout(r, 40)),
    });
    expect(slow.status).toBe('partial');
    expect(slow.reason).toBe('timeout');
    expect(slow.read).toBeGreaterThan(0);
    expect(slow.read).toBeLessThan(50);

    expect(await extractPdfText(manyPages(3), { timeoutMs: 0 })).toMatchObject({ status: 'none', reason: 'timeout' });
  });

  it('joins text items, breaking lines at hasEOL', () => {
    expect(itemsText([{ str: 'a' }, { str: ' b', hasEOL: true }, { str: 'c' }, { type: 'beginMarkedContent' }])).toBe(
      'a b\nc',
    );
  });

  it('sends PDFs to the pdf extractor up to the size cap', () => {
    expect(contextTextKind('ctx/Spec.PDF', 10)).toBe('pdf');
    expect(contextTextKind('ctx/huge.pdf', MAX_PDF_BYTES + 1)).toBe('none');
  });
});

describe('PDFs in the index', () => {
  let dir: string;
  let root: string;
  let store: FtsStore;
  let calls: string[];
  const ctx = (): string => path.join(root, 'projects', 'shop', 'items', 'SHOP-9-min-order', 'context');
  const updater = (): IndexUpdater =>
    new IndexUpdater(
      store,
      { log: () => undefined, progress: () => undefined, stopped: () => false, yield: async () => undefined },
      {
        extractPdf: (data, options) => {
          calls.push(String(data.length));
          return extractPdfText(data, options);
        },
      },
    );

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-pdf-'));
    root = path.join(dir, 'vault');
    await fs.mkdir(ctx(), { recursive: true });
    await fs.copyFile(path.join(FIXTURES, 'sample.pdf'), path.join(ctx(), 'spec.pdf'));
    await fs.copyFile(path.join(FIXTURES, 'no-text.pdf'), path.join(ctx(), 'scan.pdf'));
    store = FtsStore.open(path.join(dir, 'index', INDEX_FILE_NAME), { readOnly: false });
    calls = [];
  });

  afterEach(async () => {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const hitNames = (q: string): (string | undefined)[] => store.searchFts(q).map((h) => store.docInfo(h.doc)?.name);

  it('finds a PDF by a phrase of its text; a scanned PDF by name only (AC1, AC2)', async () => {
    await updater().full(root);
    expect(hitNames('minimum order value')).toEqual(['spec.pdf']);
    expect(store.searchFts('minimum order value')[0]).toMatchObject({ rowKind: 'context' });
    expect(hitNames('scan')).toEqual(['scan.pdf']);
    expect(store.pdfCacheSize()).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it('reuses cached text for an unchanged PDF, also across a rebuild; re-extracts a changed one (AC4)', async () => {
    await updater().full(root);
    expect(calls).toHaveLength(2);

    const u = updater();
    u.reset();
    await u.full(root);
    expect(calls).toHaveLength(2);
    expect(hitNames('minimum order value')).toEqual(['spec.pdf']);

    const spec = path.join(ctx(), 'spec.pdf');
    await fs.writeFile(spec, makePdf(['The maximum basket size is 99 items.']));
    await u.changes(root, [{ kind: 'changed', path: spec }]);
    expect(calls).toHaveLength(3);
    expect(hitNames('maximum basket')).toEqual(['spec.pdf']);
    expect(hitNames('minimum order value')).toEqual([]);
  });

  it('drops the cache row with the PDF', async () => {
    const u = updater();
    await u.full(root);
    await fs.rm(path.join(ctx(), 'scan.pdf'));
    await u.full(root);
    expect(store.pdfCacheSize()).toBe(1);
  });
});
