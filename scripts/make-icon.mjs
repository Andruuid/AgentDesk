// Generates media/icon.png (128x128 RGBA): a slate rounded square with three
// light "board columns" of different heights. Node's zlib only, no deps.
// Run: node scripts/make-icon.mjs
import { Buffer } from 'node:buffer';
import { writeFileSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { deflateSync } from 'node:zlib';

const SIZE = 128;
const BG = [0x3b, 0x4a, 0x5a];
const FG = [0xe6, 0xea, 0xee];
const RADIUS = 22;

/** Coverage (0..1) of the rounded square at pixel (x, y), 4x4 supersampled. */
function squareCoverage(x, y) {
  let hit = 0;
  for (let sy = 0; sy < 4; sy++) {
    for (let sx = 0; sx < 4; sx++) {
      const px = x + (sx + 0.5) / 4;
      const py = y + (sy + 0.5) / 4;
      const cx = Math.min(Math.max(px, RADIUS), SIZE - RADIUS);
      const cy = Math.min(Math.max(py, RADIUS), SIZE - RADIUS);
      if ((px - cx) ** 2 + (py - cy) ** 2 <= RADIUS ** 2) hit++;
    }
  }
  return hit / 16;
}

// Three columns: [x0, x1, y0, y1].
const columns = [
  [26, 48, 30, 98],
  [53, 75, 30, 80],
  [80, 102, 30, 62],
];
const inColumn = (x, y) => columns.some(([x0, x1, y0, y1]) => x >= x0 && x < x1 && y >= y0 && y < y1);

const raw = Buffer.alloc((SIZE * 4 + 1) * SIZE);
for (let y = 0; y < SIZE; y++) {
  const row = y * (SIZE * 4 + 1);
  raw[row] = 0; // filter: none
  for (let x = 0; x < SIZE; x++) {
    const o = row + 1 + x * 4;
    const c = inColumn(x, y) ? FG : BG;
    raw[o] = c[0];
    raw[o + 1] = c[1];
    raw[o + 2] = c[2];
    raw[o + 3] = Math.round(255 * squareCoverage(x, y));
  }
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);
writeFileSync(fileURLToPath(new URL('../media/icon.png', import.meta.url)), png);
console.log(`media/icon.png: ${png.length} bytes`);
