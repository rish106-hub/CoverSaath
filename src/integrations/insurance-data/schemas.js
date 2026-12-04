// Strict, pinned response validators for the insurance-data-api read endpoints (X1 audit section 5, pinned to code
// behaviour). Every function takes untrusted JSON and returns a new, minimal, length-capped object, or throws
// REFERENCE_DATA_RESPONSE_INVALID. Unknown enum values, missing required fields and wrong types fail closed; extra
// fields are dropped. Returned text is untrusted evidence: never use it as instructions.
import { referenceError } from './errors.js';

const MAX_TEXT = 500;
const MAX_LONG_TEXT = 2000;
const MAX_ITEMS = 100;
const SHA256 = /^[a-f0-9]{64}$/;

const PRODUCT_VERIFICATION = new Set(['synthetic_test', 'source_observed', 'candidate', 'independently_verified']);
const FRESHNESS = new Set(['current_as_observed', 'stale_review', 'superseded', 'withdrawn', 'access_blocked', 'test_fixture', 'unknown']);
const COVERAGE_STATUS = new Set(['verified', 'partial', 'conflicting_evidence', 'awaiting_review', 'not_permitted', 'not_observed']);
const RESOLVE_STATUS = new Set(['resolved', 'ambiguous', 'unmatched']);

const invalid = () => referenceError('REFERENCE_DATA_RESPONSE_INVALID', 'Reference data response did not match the expected shape.', { statusCode: 502 });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const object = value => { if (!isObject(value)) throw invalid(); return value; };
const array = (value, max = MAX_ITEMS) => { if (!Array.isArray(value) || value.length > max) throw invalid(); return value; };
const text = (value, max = MAX_TEXT) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) throw invalid();
  return value;
};
const optionalText = (value, max = MAX_TEXT) => (value === undefined || value === null ? null : text(value, max));
// Required but nullable (openapi `type: [string, 'null']` in a `required` list): absent fails closed, null is allowed.
const nullableText = (value, max = MAX_TEXT) => { if (value === undefined) throw invalid(); return value === null ? null : text(value, max); };
// A product name FSS could not read cleanly is sent as null (with name_unresolved: true); it is never a placeholder string.
const productNameOf = value => nullableText(value);
const oneOf = (value, allowed) => { if (typeof value !== 'string' || !allowed.has(value)) throw invalid(); return value; };
const bool = value => { if (typeof value !== 'boolean') throw invalid(); return value; };
const optionalDate = value => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 40 || Number.isNaN(Date.parse(value))) throw invalid();
  return value;
};

// openapi.yaml VerifiedFact: conditions and exceptions are arrays of strings. A bare string (older pinned shape) is
// accepted as a one-item list; anything else fails closed.
const textList = value => {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return [text(value, MAX_LONG_TEXT)];
  return array(value, 20).map(item => text(item, MAX_LONG_TEXT));
};

export function parseInsurer(raw) {
  const value = object(raw);
  return {
    id: text(value.id, 100),
    canonicalName: text(value.canonical_name),
    aliases: value.aliases === undefined ? [] : array(value.aliases, 50).map(alias => text(alias)),
  };
}

export const parseInsurerList = raw => ({ data: array(object(raw).data).map(parseInsurer) });

export function parseInsurerResolve(raw) {
  const value = object(raw);
  const status = oneOf(value.status, RESOLVE_STATUS);
  // Fail closed: only an explicit single match yields an insurer. Ambiguous or unmatched never picks a candidate.
  const insurer = status === 'resolved' ? parseInsurer(value.insurer) : null;
  return { status, insurer };
}

// FSS insurer contacts. A contact FSS marked verification 'rejected' is dropped here; shape and value checks (toll-free, e-mail) stay in
// isValidContact on the backend side. Unknown fields are ignored.
function contactSourceOf(raw) {
  if (raw === undefined || raw === null) return null;
  const source = object(raw);
  if (typeof source.document_sha256 !== 'string' || !SHA256.test(source.document_sha256)) throw invalid();
  const page = source.page === null || source.page === undefined ? null : source.page;
  if (page !== null && !(Number.isInteger(page) && page >= 1)) throw invalid();
  return { documentSha256: source.document_sha256, page };
}

export function parseInsurerContacts(raw) {
  const value = object(raw);
  const data = array(value.data).filter(item => !(isObject(item) && item.verification === 'rejected')).map(item => {
    const contact = object(item);
    return {
      id: text(contact.id, 100),
      kind: text(contact.kind, 20),
      value: text(contact.value, 200),
      purpose: optionalText(contact.purpose, 40),
      documents: Number.isInteger(contact.documents) && contact.documents >= 0 ? contact.documents : 0,
      // FSS openapi InsurerContact.source: null or { document_sha256, page } (the example PDF the contact was read from).
      source: contactSourceOf(contact.source),
    };
  });
  return { insurerId: text(value.insurer_id, 100), data };
}

export function parseProduct(raw) {
  const value = object(raw);
  return {
    productId: text(value.product_id, 100),
    insurerId: text(value.insurer_id, 100),
    productName: productNameOf(value.product_name),
    lineOfBusiness: text(value.line_of_business, 100),
    // openapi.yaml: uin_raw is required but nullable (a product may have no recorded UIN).
    uinRaw: nullableText(value.uin_raw, 100),
    verificationStatus: oneOf(value.verification_status, PRODUCT_VERIFICATION),
    dataCoverage: optionalText(value.data_coverage, 100),
    lastObservedAt: optionalDate(value.last_observed_at),
  };
}

export function parseProductSearch(raw) {
  const products = array(object(raw).data).map(parseProduct);
  // A UIN or name search that matches more than one product is ambiguous: report it, never choose.
  return { products, ambiguous: products.length > 1 };
}

export function parseVersion(raw) {
  const value = object(raw);
  return {
    versionId: text(value.version_id, 100),
    productId: text(value.product_id, 100),
    wordingVersion: text(value.wording_version, 100),
    versionStatus: text(value.version_status, 100),
    freshness: oneOf(value.freshness, FRESHNESS),
    effectiveFrom: optionalDate(value.effective_from),
    effectiveTo: optionalDate(value.effective_to),
    sourceObservedAt: optionalDate(value.source_observed_at),
  };
}

export const parseVersionList = raw => ({ data: array(object(raw).data).map(parseVersion) });

function parseEvidence(raw) {
  const value = object(raw);
  const sha256 = text(value.sha256, 64);
  if (!SHA256.test(sha256)) throw invalid();
  if (!Number.isInteger(value.page_number) || value.page_number < 1) throw invalid();
  const pageSha256 = value.page_sha256 === undefined || value.page_sha256 === null ? null : text(value.page_sha256, 64);
  if (pageSha256 !== null && !SHA256.test(pageSha256)) throw invalid();
  // FSS evidence quotes are OCR lines on this endpoint too: fold line breaks and tabs (foldQuoteBreaks) before the CONTROL check, or every
  // multi-line quote is dropped and its extracted_unverified fact stays unknown. Nothing else is changed: the quote is not trimmed.
  const quote = parseQuote({ ...value, quote: typeof value.quote === 'string' ? foldQuoteBreaks(value.quote) : value.quote });
  return { documentId: text(value.document_id, 100), pageNumber: value.page_number, sha256, pageSha256, quote };
}

// ADR 0036: a verbatim quote of 12..200 characters, kept exactly as sent (never trimmed), only when FSS says quote_included. A quote
// outside the bounds, with a control character other than a plain space, or without quote_included === true is not kept (null).
// A run of tabs, newlines or carriage returns (with the plain spaces around it) becomes one space. Only [ \t\n\r] is folded, so bidi, zero-width,
// U+2028/2029 and other C0/C1 characters still reach the CONTROL check and drop the quote.
const foldQuoteBreaks = quote => quote.replace(/ *[\t\n\r][\t\n\r ]*/g, ' ');
const QUOTE_MIN = 12;
const QUOTE_MAX = 200;
// Also bidi overrides and isolates (U+202A-202E, U+2066-2069) and zero-width or direction marks (U+200B-200F, U+FEFF): they could make a quote read differently from what was sent.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
function parseQuote(value) {
  if (value.quote_included !== true || typeof value.quote !== 'string') return null;
  const quote = value.quote;
  if (quote.length < QUOTE_MIN || quote.length > QUOTE_MAX || CONTROL.test(quote) || !/\S/.test(quote)) return null;
  return quote;
}

// FSS fact type -> coverage family. Mirrors insurance-data-api apps/api/src/products.routes.ts (the `families` CTE and
// `familyTypes`); coverage is reported per family, never per fact type. Types outside the map have no family and stay unknown.
export const FSS_FACT_FAMILY = Object.freeze({
  room_rent_limit: 'room_rent_limit',
  copay: 'copay',
  initial_waiting_period: 'waiting_periods',
  pre_existing_disease_waiting_period: 'waiting_periods',
  specific_disease_waiting_period: 'waiting_periods',
  excluded_conditions: 'exclusions',
});
export const familyForFactType = factType => (Object.hasOwn(FSS_FACT_FAMILY, factType) ? FSS_FACT_FAMILY[factType] : null);
// A family is usable when FSS reports it verified or partial; anything else (awaiting_review, not_permitted,
// not_observed, conflicting_evidence) never yields a decided value.
const USABLE_FAMILY_STATUS = new Set(['verified', 'partial']);
export const MAX_FACT_PAGES = 5;

const optionalNumber = value => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid();
  return value;
};
// openapi FactValue. Structured fields are kept (bounded); unknown keys are dropped. `kind` is tolerated when absent.
function parseValue(raw) {
  if (raw === undefined || raw === null) return null;
  const value = object(raw);
  const duration = value.duration === undefined || value.duration === null ? null : (() => {
    const d = object(value.duration);
    return { value: optionalNumber(d.value), unit: text(d.unit, 20) };
  })();
  return {
    kind: optionalText(value.kind, 40),
    number: optionalNumber(value.number),
    amount: optionalNumber(value.amount),
    percentage: optionalNumber(value.percentage),
    unit: optionalText(value.unit, 40),
    currency: optionalText(value.currency, 10),
    denominator: optionalText(value.denominator, 100),
    text: optionalText(value.text, MAX_LONG_TEXT),
    limitType: optionalText(value.limit_type, 60),
    appliesTo: optionalText(value.applies_to, 20),
    period: optionalText(value.period, 20),
    periodType: optionalText(value.period_type, 60),
    duration,
    roomCategories: value.room_categories === undefined ? [] : array(value.room_categories, 20).map(c => text(c, 100)),
    applicableCondition: optionalText(value.applicable_condition, MAX_LONG_TEXT),
    exclusionCategory: optionalText(value.exclusion_category, 60),
    scope: optionalText(value.scope, MAX_LONG_TEXT),
  };
}

function parseFact(raw, versionSynthetic, coverageByFamily) {
  const value = object(raw);
  const fact = {
    factId: text(value.fact_id, 100),
    factType: text(value.fact_type, 100),
    valueText: optionalText(isObject(value.value) ? value.value.text : null, MAX_LONG_TEXT),
    value: parseValue(value.value),
    conditions: textList(value.conditions),
    exceptions: textList(value.exceptions),
    verificationStatus: text(value.verification_status, 100),
    taxonomyVersion: optionalText(value.taxonomy_version, 100),
    reviewId: optionalText(value.review_id, 100),
    reviewerId: optionalText(value.reviewer_id, 100),
    sourceFreshness: optionalText(value.source_freshness, 100),
    evidence: array(value.evidence ?? [], 20).map(parseEvidence),
  };
  // X1 rule 4: usable only when independently verified, non-synthetic, evidenced and its FAMILY coverage is verified or
  // partial. Coverage is keyed by family (FSS_FACT_FAMILY), not by fact type.
  const familyName = familyForFactType(fact.factType);
  const family = familyName === null ? null : coverageByFamily.get(familyName) ?? null;
  // Strict: a missing `shown` or exactly true is shown; anything else (false, "false", 0, null) hides the fact.
  const shown = value.shown === undefined || value.shown === true;
  const usable = shown && fact.verificationStatus === 'independently_verified' && versionSynthetic === false
    && fact.evidence.length > 0 && USABLE_FAMILY_STATUS.has(family);
  // ADR 0036: a model-extracted fact of a non-synthetic version is kept as `unchecked` only when at least one PARSED evidence item has
  // a page and a valid quote (the gate is on the parsed items, never on the raw array). FSS may also send a per-fact `shown`: false
  // blanks it. It is never `verified`.
  const unchecked = !usable && fact.verificationStatus === 'extracted_unverified' && versionSynthetic === false && shown
    && family !== 'conflicting_evidence' && family !== 'not_permitted'
    && fact.evidence.some(item => item.pageNumber >= 1 && item.quote !== null);
  const outcome = usable ? 'verified' : unchecked ? 'unchecked' : family === 'conflicting_evidence' ? 'conflicting' : 'unknown';
  if (unchecked) return { ...fact, outcome, family: familyName };
  // Never carry the value forward unless usable: a non-usable fact is `unknown`/`conflicting`, not a decided value.
  // Conditions and exceptions qualify a value, so they are dropped with it.
  if (!usable) return { ...fact, valueText: null, value: null, conditions: [], exceptions: [], outcome, family: familyName };
  return { ...fact, outcome, family: familyName };
}

export function parseFacts(raw) {
  const value = object(raw);
  const versionSynthetic = bool(value.version_synthetic);
  const coverageRaw = object(value.coverage ?? {});
  const coverage = {};
  const coverageByFamily = new Map();
  for (const [family, status] of Object.entries(coverageRaw).slice(0, 50)) {
    if (!/^[a-z_]{1,64}$/.test(family)) throw invalid();
    coverage[family] = oneOf(isObject(status) ? status.status : status, COVERAGE_STATUS);
    coverageByFamily.set(family, coverage[family]);
  }
  return {
    versionId: text(value.version_id, 100),
    uinRaw: nullableText(value.uin_raw, 100),
    wordingVersion: text(value.wording_version, 100),
    versionSynthetic,
    coverage,
    facts: array(value.facts ?? []).map(fact => parseFact(fact, versionSynthetic, coverageByFamily)),
    nextCursor: nextCursor(value.next_cursor),
  };
}

/** Reads every facts page through `readPage(cursor)` (resolving to parsed facts), at most MAX_FACT_PAGES pages. Merges
 * facts; coverage and version fields come from the first page. `truncated` is true when more pages remained. */
export async function collectFactPages(readPage, { maxPages = MAX_FACT_PAGES } = {}) {
  const limit = Math.min(maxPages, MAX_FACT_PAGES);
  let merged = null;
  let cursor;
  for (let page = 0; page < limit; page += 1) {
    const current = await readPage(cursor);
    merged = merged === null ? { ...current, facts: [...current.facts] } : { ...merged, facts: [...merged.facts, ...current.facts] };
    cursor = current.nextCursor ?? null;
    if (cursor === null) return { ...merged, nextCursor: null, pages: page + 1, truncated: false };
  }
  return { ...merged, nextCursor: cursor, pages: limit, truncated: true };
}

// ---- Service-only endpoints (registry listing, name search, export by UIN) ---------------------------------------------
// These feed the backend's own detection and reference import. Their results carry the UIN, so they are never passed to a
// response body: backend code keeps them in server-side rows only.
const CURSOR = /^[A-Za-z0-9_-]{1,200}$/;
const MAX_PAGES_PER_DOCUMENT = 500;
// Real wordings have dense table pages over 40k chars (MCIHLIP21512V032021: 71,230); response and pack byte caps bound the total.
const MAX_PAGE_TEXT = 200_000;
const MAX_DOCUMENTS = 20;
const MAX_TABLES_JSON_CHARS = 100_000;

const nextCursor = value => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !CURSOR.test(value)) throw invalid();
  return value;
};

export const parseRegistryInsurers = raw => {
  const value = object(raw);
  return { insurers: array(value.data).map(parseInsurer), nextCursor: nextCursor(value.next_cursor) };
};

export const parseRegistryProducts = raw => {
  const value = object(raw);
  return { products: array(value.data).map(parseProduct), nextCursor: nextCursor(value.next_cursor) };
};

const PINCODE = /^[0-9]{6}$/;
// Network hospital export page (service-only). Public directory fields only; invalid rows fail the whole page closed.
export function parseNetworkHospitalsExport(raw) {
  const value = object(raw);
  const hospitals = array(value.data, 500).map(item => {
    const row = object(item);
    const pincode = text(row.pincode, 6);
    if (!PINCODE.test(pincode)) throw invalid();
    const coordinate = (v, limit) => {
      if (v === undefined || v === null) return null;
      const n = Number(v);
      if (!Number.isFinite(n) || Math.abs(n) > limit) throw invalid();
      return n;
    };
    return {
      id: text(row.id, 100),
      insurerId: optionalText(row.insurer_id, 100),
      tpaId: optionalText(row.tpa_id, 100),
      name: text(row.name, 200),
      address: row.address === undefined || row.address === null || row.address === '' ? '' : text(row.address, 400),
      city: text(row.city, 100),
      pincode,
      lat: coordinate(row.lat, 90),
      lng: coordinate(row.lng, 180),
      cashless: bool(row.cashless),
      sourceRef: text(row.source_ref, 200),
      validFrom: optionalDate(row.valid_from),
      validTo: optionalDate(row.valid_to),
    };
  });
  return { hospitals, nextCursor: nextCursor(value.next_cursor) };
}

export function parseProductNameSearch(raw) {
  const rows = array(object(raw).data, 20).map(item => {
    const value = object(item);
    return {
      productId: text(value.product_id, 100),
      productName: productNameOf(value.product_name),
      insurerId: text(value.insurer_id, 100),
      insurerName: text(value.insurer_name),
      lineOfBusiness: text(value.line_of_business, 100),
      uinRaw: value.uin_raw === undefined ? null : nullableText(value.uin_raw, 100),
    };
  });
  return { products: rows };
}

function parseExportPage(raw) {
  const value = object(raw);
  if (!Number.isInteger(value.page_number) || value.page_number < 1) throw invalid();
  if (typeof value.text !== 'string' || value.text.length > MAX_PAGE_TEXT) throw invalid();
  const contentSha256 = value.content_sha256 === undefined || value.content_sha256 === null ? null : text(value.content_sha256, 64);
  if (contentSha256 !== null && !SHA256.test(contentSha256)) throw invalid();
  const tables = value.tables_json === undefined || value.tables_json === null ? [] : value.tables_json;
  if (!Array.isArray(tables) || JSON.stringify(tables).length > MAX_TABLES_JSON_CHARS) throw invalid();
  return {
    pageNumber: value.page_number,
    text: value.text,
    contentSha256,
    parserVersion: text(value.parser_version, 100),
    extractionStatus: text(value.extraction_status, 100),
    tablesJson: tables,
  };
}

export function parseProductExport(raw) {
  const value = object(raw);
  const exportVersion = text(value.export_version, 64);
  if (!SHA256.test(exportVersion)) throw invalid();
  const product = object(value.product);
  const documents = array(value.documents, MAX_DOCUMENTS).map(item => {
    const doc = object(item);
    const sha256 = doc.sha256 === undefined || doc.sha256 === null ? null : text(doc.sha256, 64);
    if (sha256 !== null && !SHA256.test(sha256)) throw invalid();
    return {
      documentId: text(doc.document_id, 100),
      versionId: text(doc.version_id, 100),
      wordingVersion: text(doc.wording_version, 100),
      sha256,
      mediaType: optionalText(doc.media_type, 100),
      synthetic: bool(doc.synthetic),
      sourceObservedAt: optionalDate(doc.source_observed_at),
      sourcePages: array(doc.source_pages, MAX_PAGES_PER_DOCUMENT).map(parseExportPage),
    };
  });
  return {
    exportVersion,
    product: {
      productId: text(product.product_id, 100),
      productName: productNameOf(product.product_name),
      insurerId: text(product.insurer_id, 100),
      insurerName: text(product.insurer_name),
      lineOfBusiness: text(product.line_of_business, 100),
    },
    documents,
  };
}

// ---- UIN reference pack v1 (insurance-data-api docs/contracts/uin-pack-v1.md; FOR LEGAL REVIEW) -------------------------------------------
// One document per product UIN: page text, the facts read from it, and the verified page quotes of each fact. Strict: a wrong shape fails the
// whole pack closed (REFERENCE_DATA_RESPONSE_INVALID); bounds are the contract's own. Facts are normalised to the parsed-fact shape of
// parseFact above, so the existing mapper (fss-fact-map.js) and evidence sealing read them unchanged:
//   shown: false             dropped. FSS says the consumer may not show it.
//   independently_verified   outcome 'verified' (needs a page and a valid quote).
//   extracted_unverified     outcome 'unchecked' (ADR 0036; needs a page and a valid quote). Never 'verified'.
// A quote is kept only when it is in bounds (parseQuote) and is a verbatim slice of the cited page text carried in the pack.
// A fact whose value carries a scope (a plan, age or item variant) is conditional: it gets that scope as a condition, so it never maps as the headline term.
const PACK_MAX_FACTS = 2000;
const PACK_MAX_EVIDENCE = 5;
const PACK_MAX_PAGE_BYTES = 5_000_000;
const PACK_MAX_LIMITATIONS = 50;
const PACK_STATUS = new Set(['extracted_unverified', 'independently_verified']);
// Profile facts carry consumer keys; published facts carry FSS types. Both map to the FSS type the mapper is keyed on.
const PACK_TYPE_TO_FSS = Object.freeze({
  room_rent_limit: 'room_rent_limit',
  copay_percent: 'copay',
  copay: 'copay',
  waiting_initial: 'initial_waiting_period',
  initial_waiting_period: 'initial_waiting_period',
  waiting_ped: 'pre_existing_disease_waiting_period',
  pre_existing_disease_waiting_period: 'pre_existing_disease_waiting_period',
});
const collapse = value => value.replace(/\s+/g, ' ').trim();

function parsePackPage(raw) {
  const page = object(raw);
  if (!Number.isInteger(page.page_number) || page.page_number < 1) throw invalid();
  if (typeof page.text !== 'string' || page.text.length > MAX_PAGE_TEXT) throw invalid();
  const pageSha256 = text(page.page_sha256, 64);
  if (!SHA256.test(pageSha256)) throw invalid();
  return { pageNumber: page.page_number, text: page.text, pageSha256 };
}

export function parsePack(raw) {
  const value = object(raw);
  const packVersion = text(value.pack_version, 64);
  if (!SHA256.test(packVersion)) throw invalid();
  const product = object(value.product);
  const version = object(value.version);
  let pageBytes = 0;
  const documents = array(value.documents, MAX_DOCUMENTS).map(item => {
    const doc = object(item);
    const sha256 = text(doc.sha256, 64);
    if (!SHA256.test(sha256)) throw invalid();
    const sourcePages = array(doc.pages, MAX_PAGES_PER_DOCUMENT).map(parsePackPage);
    // A page number twice in one document is ambiguous (which text does a quote cite?): the whole pack fails closed.
    if (new Set(sourcePages.map(page => page.pageNumber)).size !== sourcePages.length) throw invalid();
    for (const page of sourcePages) pageBytes += Buffer.byteLength(page.text);
    if (pageBytes > PACK_MAX_PAGE_BYTES) throw invalid();
    return { documentId: text(doc.document_id, 100), sha256, sourcePages };
  });
  // The same document id twice would let the later entry overwrite the earlier one's hash and pages: the whole pack fails closed.
  if (new Set(documents.map(doc => doc.documentId)).size !== documents.length) throw invalid();
  const pages = new Map();
  const pageShas = new Map();
  const shaOf = new Map();
  for (const doc of documents) {
    shaOf.set(doc.documentId, doc.sha256);
    for (const page of doc.sourcePages) { pages.set(`${doc.documentId}|${page.pageNumber}`, page.text); pageShas.set(`${doc.documentId}|${page.pageNumber}`, page.pageSha256); }
  }
  const facts = [];
  for (const rawFact of array(value.facts ?? [], PACK_MAX_FACTS)) {
    const fact = parsePackFact(rawFact, { pages, pageShas, shaOf });
    if (fact) facts.push(fact);
  }
  return {
    packVersion,
    product: {
      productId: text(product.product_id, 100),
      productName: productNameOf(product.product_name),
      insurerId: text(product.insurer_id, 100),
      insurerName: text(product.insurer_name),
      lineOfBusiness: text(product.line_of_business, 100),
    },
    version: {
      versionId: text(version.version_id, 100),
      wordingVersion: text(version.wording_version, 100),
      effectiveFrom: optionalDate(version.effective_from),
      effectiveTo: optionalDate(version.effective_to),
    },
    documents,
    facts,
    limitations: array(value.limitations ?? [], PACK_MAX_LIMITATIONS).map(item => text(item, MAX_LONG_TEXT)),
  };
}

// Null for a fact the consumer may not use (shown false, an unknown status, no checkable evidence). Throws only on a wrong shape.
function parsePackFact(raw, { pages, pageShas, shaOf }) {
  const value = object(raw);
  oneOf(value.status, PACK_STATUS); // an unknown status fails the pack closed; the value is never trusted past 'unchecked' (below)
  const shown = bool(value.shown);
  const factType = text(value.fact_type, 100);
  const factId = text(value.fact_id, 100);
  const parsedValue = parseValue(value.value);
  const evidence = [];
  for (const item of array(value.evidence ?? [], PACK_MAX_EVIDENCE)) {
    const entry = object(item);
    const documentId = text(entry.document_id, 100);
    const pageSha256 = text(entry.page_sha256, 64);
    if (!Number.isInteger(entry.page_number) || entry.page_number < 1 || !SHA256.test(pageSha256)) throw invalid();
    // FSS pack quotes are OCR lines: a newline, carriage return or tab is whitespace here, not a control character. Fold them (and the plain spaces
    // around them) to one space before the bounds and CONTROL checks; only [ \t\n\r] is folded, so bidi, zero-width, U+2028/2029 and other C0/C1 still drop the quote.
    const quote = parseQuote({ quote_included: true, quote: typeof entry.quote === 'string' ? foldQuoteBreaks(entry.quote).replace(/^ +| +$/g, '') : entry.quote });
    const sha256 = shaOf.get(documentId) ?? null;
    const page = pages.get(`${documentId}|${entry.page_number}`);
    // The evidence must cite the page it was read from: a page hash that differs from the pack's own page hash is dropped, not trusted.
    if (pageShas.get(`${documentId}|${entry.page_number}`) !== pageSha256) continue;
    if (quote === null || sha256 === null || page === undefined || !(page.includes(quote) || collapse(page).includes(collapse(quote)))) continue;
    evidence.push({ documentId, pageNumber: entry.page_number, sha256, pageSha256, quote });
  }
  const mappedType = Object.hasOwn(PACK_TYPE_TO_FSS, factType) ? PACK_TYPE_TO_FSS[factType] : factType;
  if (!shown || evidence.length === 0 || parsedValue === null) return null;
  const scope = parsedValue.scope;
  const applicable = parsedValue.applicableCondition;
  // A variant's applicability (plan, age, zone, sum insured) arrives as `value.conditions`, a list of strings (uin-pack-v1: profile facts). Any condition
  // makes the fact conditional, so it never maps as the headline term. A malformed list fails the pack closed.
  const conditions = isObject(value.value) && value.value.conditions !== undefined ? textList(value.value.conditions) : [];
  return {
    factId, factType: mappedType, valueText: parsedValue.text, value: parsedValue,
    conditions: [...(typeof scope === 'string' && scope.length > 0 ? [scope] : []), ...(typeof applicable === 'string' && applicable.length > 0 ? [applicable] : []), ...conditions], exceptions: [],
    // A pack fact is NEVER a reviewed reading, whatever FSS calls it: the published pack carries no conditions or exceptions list, so an
    // `independently_verified` flag cannot yet prove the value is the headline term. It stays 'unchecked' (extracted_unverified, ADR 0036 / 0037)
    // until FSS carries conditions and exceptions on published facts. The status kept here is the downgraded one, so nothing downstream reads
    // the raw flag.
    verificationStatus: 'extracted_unverified', taxonomyVersion: null, reviewId: null, reviewerId: null, sourceFreshness: null, evidence,
    outcome: 'unchecked', family: null,
  };
}
