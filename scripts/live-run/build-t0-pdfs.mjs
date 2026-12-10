// Renders the four synthetic T0 journey documents (scripts/fixtures/synthetic-t0-documents.mjs) to PDF files under
// .local/live-run/pdfs/ (git-ignored). Rendering reuses renderLayoutPdf, so output is byte-deterministic and each page
// carries the SYNTHETIC banner. Prints file name and byte size only.
// Usage (repo root): node scripts/live-run/build-t0-pdfs.mjs
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderLayoutPdf } from './build-family-pdfs.mjs';
import { PARENTS_SCHEDULE, SECOND_SCHEDULE, FAMILY_SCHEDULE, ECARD_MOTHER } from '../fixtures/synthetic-t0-documents.mjs';

const OUT_DIR = '.local/live-run/pdfs';
export const T0_PDF_FILES = Object.freeze([
  { name: 't0-parents-schedule.pdf', layout: PARENTS_SCHEDULE },
  { name: 't0-second-schedule.pdf', layout: SECOND_SCHEDULE },
  { name: 't0-family-schedule.pdf', layout: FAMILY_SCHEDULE },
  { name: 't0-ecard-mother.pdf', layout: ECARD_MOTHER },
]);

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  for (const { name, layout } of T0_PDF_FILES) {
    const bytes = await renderLayoutPdf(layout);
    await writeFile(join(OUT_DIR, name), bytes);
    console.log('t0 pdf', name, 'bytes', bytes.length);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
