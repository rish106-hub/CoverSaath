// Renders the 11 synthetic family schedules (scripts/fixtures/synthetic-family-schedules.mjs) to one PDF each:
// .local/live-run/pdfs/family-<id>-schedule.pdf. Table cells are drawn as separate text items in a ruled grid, the way a real
// insurer PDF lays them out, and every page carries the SYNTHETIC banner as text, except L10 page 1: that page is one
// embedded image (content and banner rasterised with a built-in 5x7 bitmap font) with no text operators, so the
// scanned-page path (OCR needed, no text layer) can be exercised. Output is byte-deterministic: fixed metadata dates,
// no random ids, no object streams. The text is drawn by this generator, not extracted, so these PDFs prove nothing
// about OCR accuracy. Usage (repo root): node scripts/live-run/build-family-pdfs.mjs
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { LAYOUTS } from '../fixtures/synthetic-family-schedules.mjs';
import { tableRows } from '../../src/features/ai-analysis/eval-extractor.js';

export const SYNTHETIC_BANNER = 'SYNTHETIC FIXTURE - FICTIONAL POLICY, NOT REAL';
const OUT_DIR = '.local/live-run/pdfs';
const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 36;
const LINE_HEIGHT = 15;
const ROW_HEIGHT = 18;
const FIXED_DATE = new Date('2026-01-01T00:00:00Z');
const IMAGE_PAGE = { layoutId: 'L10', page: 1 };

// 5x7 glyphs, one hex byte per row (low 5 bits, left pixel = bit 4). Upper case only: the image text is upper-cased.
const GLYPHS = {
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11], B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e], D: [0x1e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x1e],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f], F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f], H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e], J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11], L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11], N: [0x11, 0x11, 0x19, 0x15, 0x13, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e], P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d], R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e], T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e], V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x15, 0x0a], X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04], Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  0: [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e], 1: [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  2: [0x0e, 0x11, 0x01, 0x02, 0x04, 0x08, 0x1f], 3: [0x1f, 0x02, 0x04, 0x02, 0x01, 0x11, 0x0e],
  4: [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02], 5: [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  6: [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e], 7: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  8: [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e], 9: [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  '-': [0, 0, 0, 0x1f, 0, 0, 0], ',': [0, 0, 0, 0, 0x0c, 0x04, 0x08], '.': [0, 0, 0, 0, 0, 0x0c, 0x0c],
  ':': [0, 0x0c, 0x0c, 0, 0x0c, 0x0c, 0], '/': [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
  '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02], ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  ' ': [0, 0, 0, 0, 0, 0, 0],
};
const GLYPH_SCALE = 2;
const GLYPH_ADVANCE = 6 * GLYPH_SCALE;

function pngChunk(type, body) {
  const typeAndBody = Buffer.concat([Buffer.from(type, 'ascii'), body]);
  const length = Buffer.alloc(4); length.writeUInt32BE(body.length);
  const checksum = Buffer.alloc(4); checksum.writeUInt32BE(crc32(typeAndBody));
  return Buffer.concat([length, typeAndBody, checksum]);
}

// Grey-scale PNG of the page lines, one line per row of text (table cells joined by spaces).
function renderPageImage(lines) {
  const width = PAGE_WIDTH; const height = PAGE_HEIGHT;
  const pixels = Buffer.alloc(width * height, 255);
  const plot = (x, y) => { if (x >= 0 && x < width && y >= 0 && y < height) pixels[y * width + x] = 0; };
  lines.forEach((line, lineIndex) => {
    const top = MARGIN + lineIndex * (7 * GLYPH_SCALE + 8);
    [...line.toUpperCase()].forEach((char, charIndex) => {
      const glyph = GLYPHS[char];
      if (!glyph) throw new Error(`No bitmap glyph for "${char}" in image page text.`);
      glyph.forEach((bits, glyphRow) => {
        for (let column = 0; column < 5; column += 1) {
          if (!(bits & (1 << (4 - column)))) continue;
          for (let dy = 0; dy < GLYPH_SCALE; dy += 1) for (let dx = 0; dx < GLYPH_SCALE; dx += 1) {
            plot(MARGIN + charIndex * GLYPH_ADVANCE + column * GLYPH_SCALE + dx, top + glyphRow * GLYPH_SCALE + dy);
          }
        }
      });
    });
  });
  const scanlines = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y += 1) pixels.copy(scanlines, y * (width + 1) + 1, y * width, (y + 1) * width);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(scanlines, { level: 9 })), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pageLinesAsText(blocks) {
  return blocks.flatMap(block => (block.tag === 'table' ? tableRows(block.text).map(cells => cells.join('   ')) : [block.text]));
}

function drawTextPage(doc, font, boldFont, blocks) {
  const page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  let y = PAGE_HEIGHT - MARGIN;
  page.drawText(SYNTHETIC_BANNER, { x: MARGIN, y, size: 9, font: boldFont });
  y -= LINE_HEIGHT * 2;
  for (const block of blocks) {
    if (block.tag === 'table') {
      const rows = tableRows(block.text);
      const columns = Math.max(...rows.map(cells => cells.length));
      const columnWidth = (PAGE_WIDTH - 2 * MARGIN) / columns;
      for (const cells of rows) {
        cells.forEach((cell, column) => {
          // A cell wider than its column would overlap its neighbour and corrupt the reading order; fail loudly.
          if (font.widthOfTextAtSize(cell, 9) > columnWidth - 8) throw new Error(`Cell "${cell}" is too wide for its column.`);
          const x = MARGIN + column * columnWidth;
          page.drawRectangle({ x, y: y - 5, width: columnWidth, height: ROW_HEIGHT, borderColor: rgb(0, 0, 0), borderWidth: 0.5 });
          page.drawText(cell, { x: x + 4, y, size: 9, font });
        });
        y -= ROW_HEIGHT;
      }
      y -= LINE_HEIGHT;
    } else {
      const size = block.tag === 'headline' ? 11 : 9;
      if (font.widthOfTextAtSize(block.text, size) > PAGE_WIDTH - 2 * MARGIN) throw new Error(`Line "${block.text}" is too wide.`);
      page.drawText(block.text, { x: MARGIN, y, size, font: block.tag === 'headline' ? boldFont : font });
      y -= LINE_HEIGHT * 1.5;
    }
    if (y < MARGIN) throw new Error('Page content overflows the page.');
  }
}

export async function renderLayoutPdf(layout) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const boldFont = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const { page, blocks } of [...layout.pages].sort((a, b) => a.page - b.page)) {
    if (layout.id === IMAGE_PAGE.layoutId && page === IMAGE_PAGE.page) {
      const image = await doc.embedPng(renderPageImage([SYNTHETIC_BANNER, '', ...pageLinesAsText(blocks)]));
      doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]).drawImage(image, { x: 0, y: 0, width: PAGE_WIDTH, height: PAGE_HEIGHT });
    } else {
      drawTextPage(doc, font, boldFont, blocks);
    }
  }
  doc.setTitle(`${layout.insurer} family schedule ${layout.id}`);
  doc.setProducer('synthetic family schedule builder');
  doc.setCreator('synthetic family schedule builder');
  doc.setCreationDate(FIXED_DATE);
  doc.setModificationDate(FIXED_DATE);
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  for (const layout of LAYOUTS) {
    const bytes = await renderLayoutPdf(layout);
    await writeFile(join(OUT_DIR, `family-${layout.id}-schedule.pdf`), bytes);
    console.log('family pdf', layout.id, 'pages', layout.pages.length, 'bytes', bytes.length);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
