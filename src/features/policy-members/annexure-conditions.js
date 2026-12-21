// Annexure reader: reads the per-member "Health Condition : Pre Existing Disease" annexure that some schedules print near the end
// (a "Member Name" line, a "Health Condition" line, an "ICD CODE Description" heading, then a run of N ICD codes and a run of N
// descriptions). Pure code, no model.
// Why it exists: page 4 of the same schedule names the declared condition, but the annexure carries the coded detail; the setup step shows
// it as extra detail on the member's card. It never adds a member and never decides a condition: the extractor attaches it by name.
// Codes and descriptions are paired only when the counts are equal; with unequal counts every code is kept with an empty text, because
// guessing the pairing would put a wrong description beside a code.
import { isGenericPed } from './condition-lexicon.js';

const SKIPPED_TAGS = new Set(['image', 'image-caption']);
const ICD = /^[A-Z]\d{2}(?:\.[0-9A-Z]{1,4})?$/;
const MAX_DETAILS = 20;
const MAX_CODE = 8;
const MAX_TEXT = 160;

const normalizeLabel = text => String(text ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

function* linesOf(pages) {
  for (const entry of Array.isArray(pages) ? pages : []) {
    if (!entry || !Array.isArray(entry.blocks)) continue;
    for (const block of entry.blocks) {
      if (!block || typeof block.text !== 'string' || block.tag === 'table' || SKIPPED_TAGS.has(block.tag)) continue;
      for (const line of block.text.split('\n')) if (line.trim()) yield line.trim();
    }
  }
}

// Person names keep non-Latin letters; labels below stay ASCII so bilingual headings still match.
const nameKeyOf = text => String(text ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

function finish(record) {
  if (!record?.ped || !record.codes.length) return null;
  const paired = record.texts.length === record.codes.length;
  const details = record.codes.slice(0, MAX_DETAILS).map((code, index) => ({ code: code.slice(0, MAX_CODE), text: paired ? record.texts[index].slice(0, MAX_TEXT) : '' }));
  return { nameKey: nameKeyOf(record.name), details };
}

/** Resolves [{ nameKey, details: [{ code, text }] }] for each annexure record marked as a pre-existing disease with at least one code. */
export function readAnnexureConditions(pages) {
  const out = [];
  let record = null;
  const close = () => { const done = finish(record); if (done) out.push(done); record = null; };
  let icdHeadingSeen = false;
  for (const line of linesOf(pages)) {
    const pair = /^([^:：]{1,70}?)\s*[:：]\s*(.*)$/.exec(line);
    if (pair) {
      const key = normalizeLabel(pair[1]);
      if (key === 'member name') {
        close();
        record = { name: pair[2], ped: false, collecting: false, codes: [], texts: [] };
      } else if (record && !record.collecting && key === 'health condition') {
        record.ped = isGenericPed(pair[2]);
      } else if (record) {
        close();
      }
      icdHeadingSeen = false;
      continue;
    }
    if (!record) continue;
    const words = normalizeLabel(line);
    if (!record.collecting) {
      if (words === 'icd code description' || (icdHeadingSeen && words === 'description')) { record.collecting = true; icdHeadingSeen = false; } else icdHeadingSeen = words === 'icd code';
      continue;
    }
    if (ICD.test(line) && record.texts.length === 0) { record.codes.push(line); continue; }
    record.texts.push(line);
    if (record.texts.length >= record.codes.length) close();
  }
  close();
  return out;
}
