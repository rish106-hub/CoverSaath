// Renders the five synthetic product schedules (scripts/fixtures/synthetic-product-schedules.mjs) to one PDF each:
// .local/live-run/pdfs/product-<uin>-schedule.pdf. Upload one per throwaway household with journey-v08.mjs --expect-uin <uin>.
// Why it exists: the multi-insurer chat eval (#418) needs a schedule that prints each product's UIN. Output is byte-deterministic
// (renderLayoutPdf fixes dates and ids), like build-family-pdfs.mjs. The text is drawn by the generator, so these PDFs prove
// nothing about OCR accuracy. Usage (repo root): node scripts/live-run/build-product-schedules.mjs
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PRODUCT_SCHEDULES } from '../fixtures/synthetic-product-schedules.mjs';
import { renderLayoutPdf } from './build-family-pdfs.mjs';

const OUT_DIR = '.local/live-run/pdfs';

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  for (const schedule of PRODUCT_SCHEDULES) {
    const bytes = await renderLayoutPdf(schedule);
    await writeFile(join(OUT_DIR, `product-${schedule.uin}-schedule.pdf`), bytes);
    console.log('product pdf', schedule.id, schedule.uin, 'bytes', bytes.length);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
