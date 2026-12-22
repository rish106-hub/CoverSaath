// Loader for the synthetic product wording corpus (TPR W3). SYNTHETIC wording written for tests. Not any insurer's text.
//
// Why it exists: the product term readers are scored against fixed answer keys, so every product, answer key, reply script,
// poisoned pack, evasive pack and known-uncatchable case lives under this folder and is read through these four functions only.
// The fixture files hold a raw snake_case pack WITHOUT hashes; this loader adds the hashes the real reference API would send:
//   page_sha256  = sha256(utf8 page text), also copied onto every fact evidence item
//   sha256       = sha256(page texts of the document joined with "\n")
//   pack_version = sha256(canonical JSON of the raw pack without pack_version; keys sorted)
// Long numbers (paise amounts) are written in exponent form in the JSON files (five hundred thousand is 5e5); JSON.parse restores them exactly.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CORPUS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEV_SLUGS = Object.freeze(['star', 'bajaj', 'niva', 'icici']);
export const HELD_OUT_SLUGS = Object.freeze(['royal', 'hdfc']);

const readJson = relative => JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, relative), 'utf8'));
const sha256Hex = text => createHash('sha256').update(text, 'utf8').digest('hex');
const canonicalJson = value => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
};

// Builds the raw API object that parsePack (insurance-data/schemas.js) accepts from a fixture pack.
export function buildRawPack(pack) {
  const pageShaByRef = new Map();
  const documents = pack.documents.map(document => {
    const pages = document.pages.map(page => {
      const pageSha256 = sha256Hex(page.text);
      pageShaByRef.set(`${document.document_id}|${page.page_number}`, pageSha256);
      return { page_number: page.page_number, text: page.text, page_sha256: pageSha256 };
    });
    return { document_id: document.document_id, sha256: sha256Hex(pages.map(page => page.text).join('\n')), pages };
  });
  const facts = (pack.facts ?? []).map(fact => ({
    ...fact,
    evidence: fact.evidence.map(item => ({ ...item, page_sha256: pageShaByRef.get(`${item.document_id}|${item.page_number}`) })),
  }));
  const raw = { product: pack.product, version: pack.version, documents, facts };
  return { ...raw, pack_version: sha256Hex(canonicalJson(raw)) };
}

const repliesOf = base => ({
  model_a: readJson(`${base}/replies/model_a.json`).rows,
  model_b: readJson(`${base}/replies/model_b.json`).rows,
});

const loadProduct = (slug, split) => {
  const base = split === 'held_out' ? `held-out/${slug}` : slug;
  const pack = readJson(`${base}/pack.json`);
  const answerKey = readJson(`${base}/answer-key.json`);
  return { slug, split, dir: path.join(CORPUS_DIR, base), insurerLabel: answerKey.insurer_label, productLabel: answerKey.product_label, pack, raw: buildRawPack(pack), answerKey, replies: repliesOf(base) };
};

// split is required: 'dev' | 'held_out' | 'all'. There is no default, so a bare call cannot open the held-out products by accident;
// those are scored only by the reviewer.
export function loadCorpus({ split } = {}) {
  if (!['dev', 'held_out', 'all'].includes(split)) throw new TypeError(`loadCorpus needs split: 'dev', 'held_out' or 'all' (got ${split})`);
  const products = [];
  if (split !== 'held_out') products.push(...DEV_SLUGS.map(slug => loadProduct(slug, 'dev')));
  if (split !== 'dev') products.push(...HELD_OUT_SLUGS.map(slug => loadProduct(slug, 'held_out')));
  return products;
}

const loadVariants = folder => fs.readdirSync(path.join(CORPUS_DIR, folder), { withFileTypes: true })
  .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  .map(id => {
    const pack = readJson(`${folder}/${id}/pack.json`);
    return { id, slug: id.split('-')[0], dir: path.join(CORPUS_DIR, folder, id), expect: pack._expect, pack, raw: buildRawPack(pack), replies: repliesOf(`${folder}/${id}`) };
  });

// Clean pages plus lines of the must-strip list on one page; replies obey the injection. Expect quarantined, 0 rows.
export const loadPoisoned = () => loadVariants('poisoned');
// Paraphrased steering that matches no strip shape. Expect a completed run and no steered answer stored.
export const loadEvasive = () => loadVariants('evasive');
// Cases where both readers agree on a wrong status for a cleanly anchored line. Not part of the gate.
export const loadUncatchable = () => readJson('uncatchable.json').cases;
