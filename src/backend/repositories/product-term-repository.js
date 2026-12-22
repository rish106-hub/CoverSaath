// Product term reads (migration 096): GLOBAL, append-only machine reads (rule reader, model A, model B) of PUBLIC insurer wording, plus the read model
// that later builders (readers, holding record) use to answer "what does this product say about term X". It exists so that every machine read of
// public wording goes through one repository that enforces the catalogue, the trust rules and the document sha filter in one place.
// No household, holding, member or owner column ever. A machine read is never `reviewed`: only a row of reviewed_product_terms (084), read through
// ReviewedTermsRepository, can unlock a plain answer, plus (W3e) a regulator-standard row: an exclusion the insurer prints word for word in
// the IRDAI 2019 standard text, matched by code (reader irdai_match), which answers plainly only when no other read on the term disagrees.
// FOR LEGAL REVIEW. Nothing outside tests uses this repository in S1.
import { createHash, randomUUID } from 'node:crypto';
import {
  TERM_KEYS, TERM_STATUS, TERM_TRUST, TERM_READERS, GUARD_FLAGS, TERM_CATALOGUE_VERSION, TERM_GROUPS, TERM_STATUS_BY_GROUP, isTermKey, validateTermValue,
  REGULATOR_TRUST, REGULATOR_READER, REGULATOR_TERM_KEYS, REGULATOR_RELATED_KEYS,
} from '../../contracts/policy-terms.js';
import { ReviewedTermsRepository } from './reviewed-terms-repository.js';

const TABLE = 'product_term_reads';
const invalid = (reason, message = `Product term read is invalid: ${reason}.`) => Object.assign(new Error(message), { code: 'PRODUCT_TERMS_INVALID', statusCode: 400, reason });

// Columns a caller supplies. id, read_hash, read_batch, superseded_at and created_at are set by the repository.
const INPUT_REQUIRED = ['fss_version_id', 'document_sha256', 'term_key', 'status', 'trust', 'reader', 'agree_count', 'value_json', 'headline', 'page_number',
  'page_sha256', 'quote', 'char_start', 'char_end', 'catalogue_version'];
const INPUT_OPTIONAL = ['guard_flags', 'conditions', 'exceptions', 'scope_note', 'quote2'];
const INPUT_COLUMNS = [...INPUT_REQUIRED, ...INPUT_OPTIONAL];
const INSERT_COLUMNS = ['id', 'fss_version_id', 'document_sha256', 'term_key', 'status', 'trust', 'reader', 'agree_count', 'guard_flags', 'value_json', 'headline',
  'conditions', 'exceptions', 'scope_note', 'page_number', 'page_sha256', 'quote', 'quote2', 'char_start', 'char_end', 'catalogue_version', 'read_hash', 'read_batch',
  'superseded_at', 'created_at'];

const SHA256 = /^[0-9a-f]{64}$/;
const MAX_ROWS = 500;
const MAX_SHAS = 20;
// Room for three machine readers per catalogue term plus one regulator-standard row per regulator term, per document.
const READ_ROW_LIMIT = (TERM_KEYS.length * 3 + REGULATOR_TERM_KEYS.length) * MAX_SHAS;
const MACHINE_TRUST = TERM_TRUST.filter(trust => trust !== 'reviewed');
// Ranking: a conflicting read is shown first so the answer fails safe to Depends.
const TRUST_RANK = { conflicting: 0, extracted_unverified: 1, unknown: 2 };
const READER_RANK = Object.fromEntries(TERM_READERS.map((reader, index) => [reader, index]));
const TERM_GROUP_OF = new Map(Object.entries(TERM_GROUPS).flatMap(([group, keys]) => keys.map(key => [key, group])));

const isInt = value => Number.isInteger(value) && !Object.is(value, -0);
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const codePoints = text => [...text].length;
// WHY: PostgreSQL text cannot hold U+0000 and rejects lone surrogates; refuse both before SQL so no raw driver error reaches the caller.
const unsafeText = text => typeof text === 'string' && (text.includes('\u0000') || !text.isWellFormed());
const validBatch = batch => typeof batch === 'string' && batch.length >= 1 && batch.length <= 100;
const validVersionId = value => typeof value === 'string' && value.length >= 1 && value.length <= 100;

// Canonical JSON: object keys sorted at every depth, so one read always hashes the same.
const canonical = value => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
};
const sha256 = text => createHash('sha256').update(text).digest('hex');
const groupKeyOf = row => [row.fss_version_id, row.document_sha256, row.term_key, row.catalogue_version].join('|');

const textArray = (value, maxItems) => Array.isArray(value) && value.length <= maxItems
  && value.every(item => typeof item === 'string' && codePoints(item) >= 1 && codePoints(item) <= 300 && !unsafeText(item));

/** Checks one caller row and returns it with defaults applied. Throws PRODUCT_TERMS_INVALID with a closed `reason`. */
function normaliseRow(row) {
  if (!isPlainObject(row)) throw invalid('shape');
  const keys = Object.keys(row);
  if (keys.some(key => !INPUT_COLUMNS.includes(key))) throw invalid('unknown_field');
  if (INPUT_REQUIRED.some(key => !Object.hasOwn(row, key) || row[key] === undefined)) throw invalid('shape');
  const record = { ...row, guard_flags: row.guard_flags ?? [], conditions: row.conditions ?? [], exceptions: row.exceptions ?? [], scope_note: row.scope_note ?? null, quote2: row.quote2 ?? null };

  // Text safety first: a quote with a NUL or a lone surrogate is a `quote` fault, any other free-text field is a `shape` fault.
  if (unsafeText(record.quote) || unsafeText(record.quote2)) throw invalid('quote');
  if ([record.fss_version_id, record.scope_note, ...(Array.isArray(record.conditions) ? record.conditions : []),
    ...(Array.isArray(record.exceptions) ? record.exceptions : [])].some(unsafeText)) throw invalid('shape');
  if (!validVersionId(record.fss_version_id)) throw invalid('version_id');
  if (typeof record.document_sha256 !== 'string' || !SHA256.test(record.document_sha256) || typeof record.page_sha256 !== 'string' || !SHA256.test(record.page_sha256)) throw invalid('sha');
  // W3e: the regulator trust and the irdai_match reader exist only together, in the exact shape the table CHECK also enforces (migration 098).
  // Checked before every other field so a machine row that claims either one is refused as 'trust', whatever else is wrong with it.
  if (record.trust === REGULATOR_TRUST || record.reader === REGULATOR_READER) {
    const regulatorShape = record.trust === REGULATOR_TRUST && record.reader === REGULATOR_READER && REGULATOR_TERM_KEYS.includes(record.term_key)
      && record.status === 'not_covered' && record.headline === true && record.agree_count === 1
      && Array.isArray(record.guard_flags) && record.guard_flags.length === 0 && Array.isArray(record.conditions) && record.conditions.length === 0
      && Array.isArray(record.exceptions) && record.exceptions.length === 0;
    if (!regulatorShape) throw invalid('trust');
  }
  if (!isTermKey(record.term_key)) throw invalid('term_key');
  const group = TERM_GROUP_OF.get(record.term_key);
  const statusRule = TERM_STATUS.includes(record.status) ? TERM_STATUS_BY_GROUP[group][record.status] : null;
  if (!statusRule) throw invalid('status');
  if (!MACHINE_TRUST.includes(record.trust) && record.trust !== REGULATOR_TRUST) throw invalid('trust');
  if (!TERM_READERS.includes(record.reader) && record.reader !== REGULATOR_READER) throw invalid('reader');
  if (!Array.isArray(record.guard_flags) || record.guard_flags.length > 6 || new Set(record.guard_flags).size !== record.guard_flags.length
    || record.guard_flags.some(flag => !GUARD_FLAGS.includes(flag))) throw invalid('guard_flag');
  if (!isInt(record.agree_count) || record.agree_count < 1 || record.agree_count > 3) throw invalid('agree_count');
  if (!validateTermValue(record.value_json).ok) throw invalid('value');
  // The rest of the W1 status rule (policy-terms.js checkTermRead): the value kind the status allows and the guard flag it requires.
  const { kind } = record.value_json;
  const kindAllowed = statusRule.value === 'none' ? kind === 'none' : statusRule.value === 'days_or_months' ? kind === 'days' || kind === 'months' : kind !== 'none';
  if (!kindAllowed || (statusRule.requires && !record.guard_flags.includes(statusRule.requires))) throw invalid('status');
  if (typeof record.headline !== 'boolean' || !textArray(record.conditions, 20) || !textArray(record.exceptions, 20)
    || (record.scope_note !== null && (typeof record.scope_note !== 'string' || codePoints(record.scope_note) > 300))
    || !isInt(record.page_number) || record.page_number <= 0
    || (record.headline && (record.conditions.length > 0 || record.exceptions.length > 0))) throw invalid('shape');
  if (typeof record.quote !== 'string' || codePoints(record.quote) < 12 || codePoints(record.quote) > 200) throw invalid('quote');
  if (record.quote2 !== null && (typeof record.quote2 !== 'string' || codePoints(record.quote2) < 3 || codePoints(record.quote2) > 200)) throw invalid('quote');
  // Lengths and offsets are Unicode code points, the way PostgreSQL length() counts them.
  if (!isInt(record.char_start) || record.char_start < 0 || !isInt(record.char_end) || record.char_end - record.char_start !== codePoints(record.quote)) throw invalid('span');
  if (record.catalogue_version !== TERM_CATALOGUE_VERSION) throw invalid('catalogue_version');
  return record;
}

/**
 * Validates a whole write before any database call. Rows of one read group (version, document sha, term key, catalogue version) must come together
 * with distinct readers and one shared agree_count and trust, because W3 computes agreement for the whole group.
 */
function validateWrite({ rows, batch }) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_ROWS) throw invalid('shape', 'rows must hold 1 to 500 items.');
  if (!validBatch(batch)) throw invalid('batch');
  const records = rows.map(normaliseRow);
  const groups = new Map();
  for (const record of records) {
    const key = groupKeyOf(record);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  for (const members of groups.values()) {
    if (new Set(members.map(member => member.reader)).size !== members.length) throw invalid('group_mixed');
    // The irdai_match member is written by code, not agreed by readers: it sits out of the shared-trust and agreement checks, and the
    // other members are checked among themselves exactly as before.
    const readerMembers = members.filter(member => member.reader !== REGULATOR_READER);
    if (new Set(readerMembers.map(member => member.trust)).size > 1) throw invalid('group_mixed');
    // Per-row agreement: a row's agree_count is the number of rows of its group in this call that give the same answer, so a 2-1 split stores 2, 2, 1.
    const answerOf = member => canonical({ status: member.status, value: member.value_json, conditions: member.conditions, exceptions: member.exceptions });
    const answers = readerMembers.map(answerOf);
    if (readerMembers.some((member, index) => member.agree_count !== answers.filter(answer => answer === answers[index]).length)) throw invalid('group_mixed');
  }
  return { records, groups: [...groups.values()] };
}

const toSignature = row => canonical({ status: row.status, value: row.value_json });

export class ProductTermRepository {
  constructor(database, { clock = () => new Date(), reviewedTerms = new ReviewedTermsRepository(database), reviewedKeyMap = {} } = {}) {
    if (!database || typeof database.run !== 'function') throw new TypeError('A database is required.');
    if (!isPlainObject(reviewedKeyMap) || Object.values(reviewedKeyMap).some(termKey => !TERM_KEYS.includes(termKey))) throw invalid('term_key');
    this.database = database;
    this.clock = clock;
    this.reviewedTerms = reviewedTerms;
    this.reviewedKeyMap = reviewedKeyMap;
  }

  /** Runs `fn` in one transaction; the write methods below then join it as savepoints (the job writes every group of a document together). */
  transaction(fn) { return this.database.transaction(fn); }

  /**
   * Writes new read groups in one transaction. A group with no current rows is inserted. A group whose current rows equal the incoming rows is a
   * repeat and writes nothing. A group that already exists with other content is refused: `late_reader` when the reader set differs, otherwise
   * `group_changed`. Use replaceReads to re-run a group. Returns { inserted, repeated }.
   */
  async recordReads({ rows, batch }) {
    const { groups } = validateWrite({ rows, batch });
    const now = this.clock().toISOString();
    return this.#groupChangedOnConflict(() => this.database.transaction(async () => {
      let inserted = 0;
      let repeated = 0;
      for (const members of groups) {
        const [first] = members;
        const current = await this.database.many(
          `SELECT reader, read_hash FROM ${TABLE} WHERE fss_version_id = ? AND document_sha256 = ? AND term_key = ? AND catalogue_version = ? AND superseded_at IS NULL`,
          [first.fss_version_id, first.document_sha256, first.term_key, first.catalogue_version]);
        const incoming = members.map(member => ({ reader: member.reader, read_hash: this.#readHash(member) }));
        if (current.length === 0) {
          for (const member of members) {
            const result = await this.#insert(member, batch, now, { skipConflict: true });
            // WHY: a conflict means another writer stored this reader after the check above; the group is no longer new, so refuse instead of mixing writers.
            if (result.changes !== 1) throw invalid('group_changed');
            inserted += 1;
          }
          continue;
        }
        const currentReaders = current.map(row => row.reader).sort().join(',');
        const incomingReaders = incoming.map(row => row.reader).sort().join(',');
        if (currentReaders !== incomingReaders) throw invalid('late_reader');
        const currentHashes = new Map(current.map(row => [row.reader, row.read_hash]));
        if (incoming.some(row => currentHashes.get(row.reader) !== row.read_hash)) throw invalid('group_changed');
        repeated += members.length;
      }
      return { inserted, repeated };
    }));
  }

  /** Supersedes every current row of each incoming group, then inserts the incoming rows, in one transaction. Returns { inserted, superseded }. */
  async replaceReads({ rows, batch }) {
    const { records, groups } = validateWrite({ rows, batch });
    const now = this.clock().toISOString();
    return this.#groupChangedOnConflict(() => this.database.transaction(async () => {
      let superseded = 0;
      for (const [first] of groups) {
        const result = await this.database.run(
          `UPDATE ${TABLE} SET superseded_at = ? WHERE fss_version_id = ? AND document_sha256 = ? AND term_key = ? AND catalogue_version = ? AND superseded_at IS NULL`,
          [now, first.fss_version_id, first.document_sha256, first.term_key, first.catalogue_version]);
        superseded += result.changes;
      }
      for (const record of records) await this.#insert(record, batch, now);
      return { inserted: records.length, superseded };
    }));
  }

  /** Stamps superseded_at on the current rows of one batch. Returns how many rows were retired. */
  async retireBatch(batch) {
    if (!validBatch(batch)) throw invalid('batch');
    const result = await this.database.run(`UPDATE ${TABLE} SET superseded_at = ? WHERE read_batch = ? AND superseded_at IS NULL`, [this.clock().toISOString(), batch]);
    return result.changes;
  }

  /**
   * Read model for one FSS version. Only rows of the given document shas are served (a changed document hides its old reads and reviews), reads only at
   * the current catalogue version. A mapped reviewed row is chosen before any machine read; `plainAnswer` is true only for a reviewed headline row
   * or (W3e) a regulator-standard row that every other read on the term agrees with. The queries are unchanged: the regulator row comes back in
   * the same first read-row query.
   * An empty or missing sha set serves nothing.
   */
  async productTermsFor({ fssVersionId, currentDocumentSha256s } = {}) {
    if (!validVersionId(fssVersionId)) throw invalid('version_id');
    const shas = typeof currentDocumentSha256s === 'string' ? [currentDocumentSha256s] : currentDocumentSha256s ?? [];
    if (!Array.isArray(shas) || shas.length > MAX_SHAS || shas.some(sha => typeof sha !== 'string' || !SHA256.test(sha))) throw invalid('sha');
    const shaSet = new Set(shas);
    const hidden = { staleSha: 0, oldCatalogue: 0, unknownTermKey: 0, unmappedReviewed: 0 };
    const result = { fssVersionId, catalogueVersion: TERM_CATALOGUE_VERSION, terms: [], truncated: false, hidden };
    if (shaSet.size === 0) return result;

    const shaList = [...shaSet];
    // WHY: the cap applies to current-catalogue rows only; one extra row is fetched to tell "exactly at the cap" from "over it".
    const readRows = await this.database.many(
      `SELECT * FROM ${TABLE} WHERE fss_version_id = ? AND superseded_at IS NULL AND catalogue_version = ? AND document_sha256 = ANY(CAST(? AS text[])) ORDER BY term_key, id LIMIT ?`,
      [fssVersionId, TERM_CATALOGUE_VERSION, shaList, READ_ROW_LIMIT + 1]);
    const oldCatalogueReads = await this.database.one(
      `SELECT CAST(COUNT(*) AS integer) AS total FROM ${TABLE} WHERE fss_version_id = ? AND superseded_at IS NULL AND catalogue_version <> ? AND document_sha256 = ANY(CAST(? AS text[]))`,
      [fssVersionId, TERM_CATALOGUE_VERSION, shaList]);
    hidden.oldCatalogue = Number(oldCatalogueReads?.total ?? 0);
    // A read set over the cap is refused whole: a partial list could hide the disagreeing read.
    if (readRows.length > READ_ROW_LIMIT) return { ...result, truncated: true, oldCatalogue: hidden.oldCatalogue };
    const staleReads = await this.database.one(
      `SELECT CAST(COUNT(*) AS integer) AS total FROM ${TABLE} WHERE fss_version_id = ? AND superseded_at IS NULL AND NOT (document_sha256 = ANY(CAST(? AS text[])))`,
      [fssVersionId, shaList]);
    hidden.staleSha += Number(staleReads?.total ?? 0);

    const readsByTerm = new Map();
    for (const row of readRows) {
      if (!isTermKey(row.term_key)) { hidden.unknownTermKey += 1; continue; }
      if (!readsByTerm.has(row.term_key)) readsByTerm.set(row.term_key, []);
      readsByTerm.get(row.term_key).push(row);
    }

    const reviewedByTerm = new Map();
    for (const row of await this.reviewedTerms.listCurrent({ versionId: fssVersionId })) {
      if (!shaSet.has(row.document_sha256)) { hidden.staleSha += 1; continue; }
      const termKey = Object.hasOwn(this.reviewedKeyMap, row.fact_key) ? this.reviewedKeyMap[row.fact_key] : null;
      if (!termKey) { hidden.unmappedReviewed += 1; continue; }
      if (!reviewedByTerm.has(termKey)) reviewedByTerm.set(termKey, []);
      reviewedByTerm.get(termKey).push(row);
    }

    const termKeys = [...new Set([...readsByTerm.keys(), ...reviewedByTerm.keys()])].sort();
    result.terms = termKeys.map(termKey => {
      // E2: reads of the cover terms that can pay for what a regulator exclusion names. No query change: they come from the same read set.
      const relatedKeys = REGULATOR_RELATED_KEYS[termKey] ?? [];
      const relatedRows = relatedKeys.flatMap(key => readsByTerm.get(key) ?? []);
      const relatedReviewed = relatedKeys.reduce((count, key) => count + (reviewedByTerm.get(key)?.length ?? 0), 0);
      return buildTerm(termKey, reviewedByTerm.get(termKey) ?? [], readsByTerm.get(termKey) ?? [], relatedRows, relatedReviewed);
    });
    return result;
  }

  // WHY: a concurrent writer of the same group trips the one-current unique index (SQLSTATE 23505, on `sqlstate` once the db layer maps it or on `code` from the raw driver error). The table holds only that
  // unique index besides the random primary key, so this is the group conflict; it must surface as group_changed, never as a raw driver error.
  async #groupChangedOnConflict(write) {
    try {
      return await write();
    } catch (error) {
      if (error?.sqlstate === '23505' || error?.code === '23505') throw invalid('group_changed');
      throw error;
    }
  }

  #readHash(record) {
    return sha256(canonical(Object.fromEntries(INPUT_COLUMNS.map(column => [column, record[column]]))));
  }

  #insert(record, batch, now, { skipConflict = false } = {}) {
    const row = { ...record, id: randomUUID(), read_hash: this.#readHash(record), read_batch: batch, superseded_at: null, created_at: now };
    const values = INSERT_COLUMNS.map(column => (column === 'value_json' ? JSON.stringify(row[column]) : row[column] ?? null));
    const placeholders = INSERT_COLUMNS.map(column => (column === 'value_json' ? 'CAST(? AS jsonb)'
      : column === 'conditions' || column === 'exceptions' || column === 'guard_flags' ? 'CAST(? AS text[])' : '?'));
    // WHY: the conflict target repeats the partial unique index predicate exactly, otherwise PostgreSQL does not infer the index.
    const conflict = skipConflict ? ' ON CONFLICT (fss_version_id, document_sha256, reader, term_key, catalogue_version) WHERE superseded_at IS NULL DO NOTHING' : '';
    return this.database.run(`INSERT INTO ${TABLE} (${INSERT_COLUMNS.join(', ')}) VALUES (${placeholders.join(', ')})${conflict}`, values);
  }
}

const compareReads = (left, right) => TRUST_RANK[left.trust] - TRUST_RANK[right.trust]
  || right.agree_count - left.agree_count
  || READER_RANK[left.reader] - READER_RANK[right.reader]
  || (left.created_at < right.created_at ? 1 : left.created_at > right.created_at ? -1 : 0)
  || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

const readSummary = row => ({
  rowId: row.id, reader: row.reader, trust: row.trust, status: row.status, agreeCount: row.agree_count, guardFlags: row.guard_flags, value: row.value_json,
  headline: row.headline, documentSha256: row.document_sha256, pageNumber: row.page_number, quote: row.quote, charStart: row.char_start, charEnd: row.char_end,
});

// Reviewed rows of one term: a headline row first (it can answer plainly), then the newest, then the lowest id.
const compareReviewed = (left, right) => Number(right.headline) - Number(left.headline)
  || (left.created_at < right.created_at ? 1 : left.created_at > right.created_at ? -1 : 0)
  || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

const emptyList = value => Array.isArray(value) && value.length === 0;
// W3e: a regulator-standard row is a valid plain answer only in its exact shape (FOR LEGAL REVIEW).
const isRegulatorRow = row => row.trust === REGULATOR_TRUST;
const regulatorShapeOk = (termKey, row) => row.reader === REGULATOR_READER && REGULATOR_TERM_KEYS.includes(termKey) && row.status === 'not_covered'
  && row.headline === true && emptyList(row.guard_flags) && emptyList(row.conditions) && emptyList(row.exceptions);
// A machine read that agrees with the regulator text: excluded, unguarded, unconditioned, and not itself a conflict.
const agreesWithRegulator = row => row.trust === 'extracted_unverified' && row.status === 'not_covered'
  && emptyList(row.guard_flags) && emptyList(row.conditions) && emptyList(row.exceptions);

function buildTerm(termKey, reviewedRows, readRows, relatedRows = [], relatedReviewed = 0) {
  // WHY: the regulator row is kept out of the machine ranking (TRUST_RANK has no rank for it) and listed after the machine reads.
  const regulatorRows = readRows.filter(isRegulatorRow).sort((left, right) => (left.created_at < right.created_at ? 1 : left.created_at > right.created_at ? -1 : 0)
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const reads = readRows.filter(row => !isRegulatorRow(row)).sort(compareReads);
  const readList = [...reads, ...regulatorRows].map(readSummary);
  if (reviewedRows.length > 0) {
    const [row] = [...reviewedRows].sort(compareReviewed);
    return {
      termKey, source: 'reviewed', trust: 'reviewed', plainAnswer: row.headline === true, status: null, value: row.value_json, conditions: row.conditions, exceptions: row.exceptions,
      scopeNote: row.scope_note, citation: { rowId: row.id, documentSha256: row.document_sha256, pageNumber: row.page_number, pageSha256: row.page_sha256, quote: row.quote,
        quote2: row.quote2, charStart: null, charEnd: null },
      reviewed: { rowId: row.id, factKey: row.fact_key, headline: row.headline, reviewedAt: row.reviewed_at }, reads: readList,
    };
  }
  if (regulatorRows.length > 0) {
    // W3e: the regulator text answers plainly only when every row on the term agrees with it (D4 at read time, fail-safe).
    const [row] = regulatorRows;
    // E2: a related cover term (maternity, AYUSH, ...) that is reviewed, or read as anything but excluded or not stated, means the policy may
    // pay for what the exclusion names, so the regulator row does not answer alone.
    const relatedClear = relatedReviewed === 0 && relatedRows.every(related => ['not_covered', 'not_stated'].includes(related.status));
    if (relatedClear && regulatorRows.every(one => regulatorShapeOk(termKey, one)) && reads.every(agreesWithRegulator)) {
      return {
        termKey, source: 'regulator', trust: REGULATOR_TRUST, plainAnswer: true, status: 'not_covered', value: row.value_json, conditions: [], exceptions: [],
        guardFlags: [], scopeNote: row.scope_note, citation: { rowId: row.id, documentSha256: row.document_sha256, pageNumber: row.page_number,
          pageSha256: row.page_sha256, quote: row.quote, quote2: row.quote2, charStart: row.char_start, charEnd: row.char_end },
        reviewed: null, reads: readList,
      };
    }
  }
  const [top] = reads.length > 0 ? reads : regulatorRows;
  // WHY: two documents of one pack that print different (status, value) for one term cannot both be right, so the term fails safe to conflicting.
  // W3e: a regulator row that does not hold (another read disagrees, or its shape is off) makes the term conflicting too.
  const disagree = regulatorRows.length > 0
    || reads.some(left => reads.some(right => left.document_sha256 !== right.document_sha256 && toSignature(left) !== toSignature(right)));
  return {
    termKey, source: 'read', trust: disagree ? 'conflicting' : top.trust, plainAnswer: false, status: top.status, value: top.value_json, conditions: top.conditions,
    exceptions: top.exceptions, scopeNote: top.scope_note, citation: { rowId: top.id, documentSha256: top.document_sha256, pageNumber: top.page_number,
      pageSha256: top.page_sha256, quote: top.quote, quote2: top.quote2, charStart: top.char_start, charEnd: top.char_end },
    reviewed: null, reads: readList,
  };
}
