// Pure checks for the reviewed product terms importer (ADR 0048, T3). Why it exists: only a fact whose review hash, owner review and quote on the
// cached insurer page all re-verify may enter reviewed_product_terms, so every check lives here as a pure function that import.mjs only wires to files
// and the database. No I/O, no database, runtime dependencies only (the importer runs as plain node in the production image).
import { createHash } from 'node:crypto';
import { getPolicyFactKey } from '../../src/contracts/policy-facts.js';
import { quoteHoldsValue } from '../../src/features/insurance-rules/quote-holds-value.js';

export const APPROVED_FORMAT = 'reviewed-terms-approved/v1';
const HEX64 = /^[0-9a-f]{64}$/;

export const sha256 = text => createHash('sha256').update(text).digest('hex');
// WHY: one whitespace rule for both sides of every quote comparison and for the preflight text hash; it must match the offline fact sheet tools.
export const collapse = text => String(text ?? '').replace(/\s+/g, ' ').trim();

const sortKeys = node => {
  if (Array.isArray(node)) return node.map(sortKeys);
  if (node && typeof node === 'object') return Object.fromEntries(Object.keys(node).sort().map(key => [key, sortKeys(node[key])]));
  return node;
};
export const canonicalJson = node => JSON.stringify(sortKeys(node));

/** The reviewed part of a fact: the owner approved exactly this, and review_hash is sha256 of its canonical JSON. */
export function factCore(header, fact) {
  return {
    uin: header.uin, fss_version_id: header.fss_version_id, document_sha256: header.document_sha256, key: fact.key, value: fact.value, headline: fact.headline,
    conditions: fact.conditions, exceptions: fact.exceptions, page: fact.page, page_sha256: fact.page_sha256, quote: fact.quote, quote2: fact.quote2 ?? null,
  };
}
export const reviewHashOf = (header, fact) => sha256(canonicalJson(factCore(header, fact)));

export const rowId = fact => `rpt_${fact.review_hash.slice(0, 24)}`;
export const batchName = (uin, now) => `${uin}-${now.toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const inRange = (text, min, max) => typeof text === 'string' && text.length >= min && text.length <= max;
const textList = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0 && item.length <= 300);

/** Whether a compiled value has the shape its registry type stores. Returns an error text or null. */
export function valueError(type, value) {
  if (!isObject(value)) return 'value is not an object';
  if (type === 'duration') return Number.isInteger(value.days) && value.days > 0 && value.days <= 36500 ? null : 'duration needs integer days';
  if (type === 'money') return Number.isInteger(value.amountMinor) && value.amountMinor >= 0 && value.currency === 'INR' ? null : 'money needs amountMinor and INR';
  if (type === 'percent') return Number.isInteger(value.bp) && value.bp >= 0 && value.bp <= 10000 ? null : 'percent needs bp 0..10000';
  if (type === 'bool') return typeof value.value === 'boolean' ? null : 'bool needs a boolean';
  if (type === 'text') return typeof value.text === 'string' && value.text.trim() !== '' ? null : 'text needs non-empty text';
  return `unsupported type ${type}`;
}

/** Header problems of one approved file, or null. */
export function headerError(header) {
  if (!isObject(header) || header.format !== APPROVED_FORMAT) return 'format';
  if (!inRange(header.uin, 1, 60) || !inRange(header.fss_version_id, 1, 100) || !HEX64.test(header.document_sha256 ?? '')) return 'header';
  if (!Array.isArray(header.facts) || header.facts.length === 0 || header.facts.length > 100) return 'facts';
  return null;
}

/**
 * One page of a verified cached pack body, rebuilt from its chunks in order joined with a newline (the same text chat quotes from). `chunks` is empty
 * when the page has none: a page with no chunks is refused, never treated as an empty page that "contains" nothing.
 */
export function rebuildPage(body, { documentId, page }) {
  const chunks = (Array.isArray(body?.chunks) ? body.chunks : []).filter(chunk => chunk?.documentId === documentId && chunk.pageNumber === page && typeof chunk.text === 'string');
  return { chunks: chunks.length, text: chunks.map(chunk => chunk.text).join('\n') };
}

export const documentOf = (body, documentSha256) => (Array.isArray(body?.documents) ? body.documents : []).find(document => document?.sha256 === documentSha256) ?? null;
// The cached page list names the page hash contentSha256 (the FSS export); pageSha256 is accepted as the older spelling.
export const pageHashOf = (document, page) => {
  const entry = (Array.isArray(document?.pages) ? document.pages : []).find(candidate => candidate?.pageNumber === page);
  return entry ? entry.contentSha256 ?? entry.pageSha256 ?? null : null;
};

/**
 * Checks one fact against its file header and the verified cached pack body (null when the pack is missing). Returns the name of the first failed
 * check, or null. Names only: a refusal never echoes a quote, a value or an identifier.
 */
export function checkFact(header, fact, body) {
  if (!isObject(fact)) return 'shape';
  const entry = getPolicyFactKey(fact.key);
  if (!entry) return 'key_not_in_registry';
  if (entry.factClass !== 'product_term') return 'key_not_product_term';
  if (valueError(entry.type, fact.value)) return 'value_invalid';
  if (typeof fact.headline !== 'boolean' || !textList(fact.conditions) || !textList(fact.exceptions)) return 'shape';
  if (fact.headline && (fact.conditions.length > 0 || fact.exceptions.length > 0)) return 'headline_with_exceptions';
  if (!Number.isInteger(fact.page) || fact.page < 1 || !HEX64.test(fact.page_sha256 ?? '') || !HEX64.test(fact.review_hash ?? '')) return 'shape';
  if (!inRange(fact.quote, 12, 200) || (fact.quote2 != null && !inRange(fact.quote2, 3, 200))) return 'shape';
  if (fact.scope_note != null && !inRange(fact.scope_note, 1, 300)) return 'shape';
  if (!inRange(fact.reviewed_at, 10, 40)) return 'shape';
  if (fact.reviewed_by !== 'owner') return 'not_owner_reviewed';
  if (reviewHashOf(header, fact) !== fact.review_hash) return 'review_hash_mismatch';
  if (!body) return 'pack_missing';
  const document = documentOf(body, header.document_sha256);
  if (!document) return 'document_sha_mismatch';
  if (pageHashOf(document, fact.page) !== fact.page_sha256) return 'page_sha_mismatch';
  const rebuilt = rebuildPage(body, { documentId: document.documentId, page: fact.page });
  if (rebuilt.chunks === 0) return 'page_without_chunks';
  const pageText = collapse(rebuilt.text);
  if (!pageText.includes(collapse(fact.quote)) || (fact.quote2 != null && !pageText.includes(collapse(fact.quote2)))) return 'quote_not_on_page';
  if (!quoteHoldsValue(entry.type, fact.value, fact.quote2 ?? fact.quote)) return 'quote_lacks_value';
  return null;
}

/** The reviewed_product_terms row (snake_case columns, no import_batch) of a checked fact. */
export const rowOf = (header, fact) => ({
  id: rowId(fact), fss_version_id: header.fss_version_id, document_sha256: header.document_sha256, fact_key: fact.key, value_json: fact.value, headline: fact.headline,
  conditions: fact.conditions, exceptions: fact.exceptions, scope_note: fact.scope_note ?? null, page_number: fact.page, page_sha256: fact.page_sha256, quote: fact.quote,
  quote2: fact.quote2 ?? null, review_hash: fact.review_hash, reviewed_by: fact.reviewed_by, reviewed_at: fact.reviewed_at,
});

/** Per-page preflight of one hash row against the verified pack body. Counts only. */
export function preflightPage(row, body) {
  const document = documentOf(body, row.documentSha256);
  if (!document) return { shaMatch: false, textMatch: false, noChunks: false, documentMissing: true };
  const rebuilt = rebuildPage(body, { documentId: document.documentId, page: row.page });
  return {
    shaMatch: pageHashOf(document, row.page) === row.contentSha256,
    textMatch: rebuilt.chunks > 0 && sha256(collapse(rebuilt.text)) === row.collapsedTextSha256,
    noChunks: rebuilt.chunks === 0,
    documentMissing: false,
  };
}
