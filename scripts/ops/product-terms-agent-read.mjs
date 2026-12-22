// Shared helpers for the offline agent read of insurer product terms (TPR S1, W3c).
// Why it exists: two offline reader agents take the place of the paid model readers. Their replies must still pass the shipped anchor check
// (checkRow), agreement (agree) and the repository, so the export and import scripts share one definition of the chunk inputs, the reply
// lookup and the per-document import steps. Pure module: no I/O at import time, no database or repository import (the repository is injected).
//
// Public insurer wording only. No household, holding, member, grant or consent value is read, passed or written here. The only ids that
// appear in any output are the FSS version id, the document sha and the write batch id. The UIN stays in memory inside fetchPackByVersion.
import { createHash } from 'node:crypto';
import { TERM_CATALOGUE_VERSION } from '../../src/contracts/policy-terms.js';
import { buildPromptContract, validateTaskOutput } from '../../src/features/ai-analysis/index.js';
import { gateText } from '../../src/features/ai-analysis/privacy-evidence-gate.js';
import { agree } from '../../src/features/policy-record/product-read/agree.js';
import { checkRow } from '../../src/features/policy-record/product-read/anchor-check.js';
import {
  READER_TASKS, buildReadInput, chunksFor, fragmentPages, readModelTerms, stripInstructionLines,
} from '../../src/features/policy-record/product-read/model-form.js';
import { readRuleTerms } from '../../src/features/policy-record/product-read/rule-reader.js';
import { matchDocument, regulatorRow } from '../../src/features/policy-record/product-read/irdai-standard-match.js';

export const EXPORT_FORMAT = 'w3c-export/v1';
export const INPUT_FORMAT = 'w3c-input/v1';
export const REPLY_FORMAT = 'w3c-reply/v1';
export const MODEL_READERS = Object.freeze(['model_a', 'model_b']);
export const MAX_VERSIONS = 100;
export const VERSION_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
export const SHA256 = /^[0-9a-f]{64}$/;
// Chunk ids come from model-form.js (a1, a2, b1.1, b2.2, b1.1-2); they become file names, so the shape is closed here too.
export const CHUNK_ID = /^[ab][0-9]{1,3}(?:\.[12])?(?:-[0-9]{1,3})?$/;
// Same byte limit model-form.js uses for its own fragment pre-gate.
const GATE_OPTIONS = Object.freeze({ knownIdentifiers: [], maxBytes: 16_000 });

const sha256Hex = text => createHash('sha256').update(text, 'utf8').digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// A version id is also a directory name, so ".", ".." and other dot-only ids are refused on top of the pattern.
export const validVersionId = value => typeof value === 'string' && VERSION_ID.test(value) && !/^\.+$/.test(value);

/** The gateway's own payload digest (model-gateway.js: sha256 of system, newline, evidence). */
export function inputSha({ system, evidence }) {
  return sha256Hex(`${system}\n${evidence}`);
}

/** One FSS version id per line; blank lines and # lines are ignored; duplicates collapse. Returns { versions, invalid } (invalid is a count). */
export function readVersionList(text) {
  const seen = new Set();
  const versions = [];
  let invalid = 0;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || seen.has(line)) continue;
    seen.add(line);
    if (validVersionId(line)) versions.push(line);
    else invalid += 1;
  }
  return { versions, invalid };
}

const isReferenceError = error => typeof error?.code === 'string' && error.code.startsWith('REFERENCE_DATA_');

const MAX_REGISTRY_PAGES = 50;
const MAX_FALLBACK_PRODUCTS = 200;
const registryByClient = new WeakMap();

// Pages the public registry once per client (public product rows only; nothing is stored or printed).
async function listRegistryProducts(client) {
  if (registryByClient.has(client)) return registryByClient.get(client);
  const products = [];
  let cursor;
  for (let page = 0; page < MAX_REGISTRY_PAGES; page += 1) {
    const { data } = await client.read('registry.products', cursor === undefined ? {} : { cursor });
    products.push(...(data?.products ?? []));
    cursor = data?.nextCursor ?? undefined;
    if (cursor === undefined) break;
  }
  registryByClient.set(client, products);
  return products;
}

// A version id reads version_product-<slug>-<10 hex>; the slug is a prefix of the product id slug, which narrows the lookup.
const versionSlug = versionId => versionId.replace(/^version_product-/, '').replace(/-[0-9a-f]{10}$/, '').toLowerCase();
const productSlug = productId => String(productId).replace(/^product_/, '').toLowerCase();

/**
 * Finds the UIN of a version without versions.facts (which needs the facts entitlement): registry.products lists products with their UIN,
 * products.versions says which product holds the version id. Returns the UIN, or null when no listed product holds the version.
 */
async function findUinThroughRegistry({ client, versionId }) {
  const products = (await listRegistryProducts(client)).filter(product => typeof product.uinRaw === 'string' && product.uinRaw.trim() !== '');
  const slug = versionSlug(versionId);
  const narrowed = products.filter(product => productSlug(product.productId).startsWith(slug));
  const candidates = narrowed.length > 0 ? narrowed : products.slice(0, MAX_FALLBACK_PRODUCTS);
  for (const product of candidates) {
    const { data } = await client.read('products.versions', { productId: product.productId });
    if ((data ?? []).some(version => version.versionId === versionId)) return product.uinRaw;
  }
  return null;
}

/**
 * Fetches the fresh public pack of one version without any household handoff: versions.facts gives the UIN, products.packByUin gives the pack.
 * When the facts route does not know the version (no facts entitlement for its product) the UIN comes from the public registry instead.
 * Returns { pack } or { skip } where skip is no_uin, version_mismatch or a reference-data error code. Any other error is rethrown.
 */
export async function fetchPackByVersion({ client, versionId }) {
  let uin;
  try {
    const facts = (await client.read('versions.facts', { versionId })).data;
    uin = typeof facts?.uinRaw === 'string' && facts.uinRaw.trim() !== '' ? facts.uinRaw : null;
  } catch (error) {
    if (!isReferenceError(error)) throw error;
    if (error.code !== 'REFERENCE_DATA_NOT_FOUND') return { skip: error.code };
    try {
      uin = await findUinThroughRegistry({ client, versionId });
    } catch (lookupError) {
      if (isReferenceError(lookupError)) return { skip: lookupError.code };
      throw lookupError;
    }
    if (uin === null) return { skip: error.code };
  }
  if (uin === null) return { skip: 'no_uin' };
  let pack;
  try {
    pack = (await client.read('products.packByUin', { uin })).data;
  } catch (error) {
    // The client refuses a UIN that fails its own normalisation with this code: the version has no usable UIN.
    if (error?.code === 'REFERENCE_DATA_REQUEST_INVALID') return { skip: 'no_uin' };
    if (isReferenceError(error)) return { skip: error.code };
    throw error;
  }
  // WHY: the by-UIN pack may serve a newer version than the one listed; reading it would store rows under the wrong version id.
  if (pack?.version?.versionId !== versionId) return { skip: 'version_mismatch' };
  return { pack };
}

const dropReason = (counts, reason) => { counts[reason] = (counts[reason] ?? 0) + 1; };

/** Gates every fragment once. Returns { usable, refusedRefs }: a refused fragment is in no input file for either reader. */
function gateFragments(fragments) {
  const usable = [];
  const refusedRefs = [];
  for (const fragment of fragments) {
    try {
      gateText(fragment.text, GATE_OPTIONS);
      usable.push(fragment);
    } catch {
      refusedRefs.push(fragment.ref);
    }
  }
  return { usable, refusedRefs };
}

/**
 * Builds the export of one pack document: its document.json content and the agent input of every chunk of both readers.
 * Returns { document, inputs: [{ reader, chunk_id, task, input_sha256, system, user }], counts }.
 */
export function exportDocument({ pack, versionId, documentSha }) {
  const source = (pack?.documents ?? []).find(item => item?.sha256 === documentSha);
  if (!source) throw new TypeError('document not in pack');
  const pages = source.sourcePages ?? [];
  const document = {
    format: EXPORT_FORMAT,
    fss_version_id: versionId,
    document_sha256: documentSha,
    catalogue_version: TERM_CATALOGUE_VERSION,
    quarantined: false,
    pages: pages.map(page => ({ page_number: page.pageNumber, page_sha256: page.pageSha256, text: page.text })),
    fragments_dropped: [],
    gate_refused_refs: [],
    chunks: [],
  };
  const counts = { gate_refused: 0, chunk_refused: 0, fragments_dropped: { page_unsplittable: 0 }, chunks: { model_a: 0, model_b: 0 } };
  const inputs = [];
  // A steering line quarantines the whole document upstream; no agent ever reads it.
  if (pages.some(page => stripInstructionLines(page.text).stripped > 0)) {
    document.quarantined = true;
    return { document, inputs, counts };
  }
  const { fragments, dropped } = fragmentPages(pages.map(page => ({ pageNumber: page.pageNumber, text: page.text })));
  document.fragments_dropped = dropped;
  counts.fragments_dropped.page_unsplittable = dropped.filter(item => item.reason === 'page_unsplittable').length;
  const { usable, refusedRefs } = gateFragments(fragments);
  document.gate_refused_refs = refusedRefs;
  counts.gate_refused = refusedRefs.length;
  for (const reader of MODEL_READERS) {
    const task = READER_TASKS[reader];
    for (const chunk of chunksFor(reader, usable)) {
      const input = buildReadInput(task, chunk);
      if (input === null) { counts.chunk_refused += 1; continue; }
      const contract = buildPromptContract(task, input);
      const digest = inputSha(contract);
      inputs.push({ reader, chunk_id: chunk.chunkId, task, input_sha256: digest, system: contract.system, user: contract.evidence });
      document.chunks.push({ reader, chunk_id: chunk.chunkId, task, file: `${reader}/${chunk.chunkId}.input.json`, input_sha256: digest });
      counts.chunks[reader] += 1;
    }
  }
  return { document, inputs, counts };
}

/**
 * Loads the agent replies of both readers. `files` is [{ reader, input, reply }]: `input` is the parsed input file (or null), `reply` the raw
 * text of the reply file (or null when the agent wrote none). A reply enters its own reader's map only when it is JSON, has the right format,
 * repeats its own input file's input_sha256 and its input file names the reader's task. Returns { byReader, invalid } with per-reader counts.
 */
export function loadReplies(files) {
  const byReader = { model_a: new Map(), model_b: new Map() };
  const invalid = { model_a: 0, model_b: 0 };
  for (const file of files ?? []) {
    if (!MODEL_READERS.includes(file?.reader) || file.reply === null || file.reply === undefined) continue;
    let reply;
    try { reply = JSON.parse(file.reply); } catch { reply = null; }
    const input = file.input;
    const ok = isObject(reply) && reply.format === REPLY_FORMAT && typeof reply.input_sha256 === 'string' && SHA256.test(reply.input_sha256)
      && isObject(input) && input.input_sha256 === reply.input_sha256 && input.task === READER_TASKS[file.reader] && isObject(reply.output);
    if (!ok) { invalid[file.reader] += 1; continue; }
    if (!byReader[file.reader].has(reply.input_sha256)) byReader[file.reader].set(reply.input_sha256, reply.output);
  }
  return { byReader, invalid };
}

const READER_OF_TASK = Object.freeze(Object.fromEntries(Object.entries(READER_TASKS).map(([reader, task]) => [task, reader])));

/**
 * The injected `call(task, input)` of readModelTerms, answered from the reply files. The reply is found by the digest of the exact prompt the
 * provider would have received, so a changed gate or prompt between export and import shows up as reply_missing. `counters` holds
 * { model_a: { invalid }, model_b: { invalid } } and gets one more invalid for a reply the gateway validator refuses (never repaired).
 */
export function fileBackedCall(replies, counters) {
  return async function call(task, input) {
    const reader = READER_OF_TASK[task];
    const contract = buildPromptContract(task, input);
    const output = reader ? replies.byReader[reader].get(inputSha(contract)) : undefined;
    if (output === undefined) throw Object.assign(new Error('reply missing'), { code: 'reply_missing' });
    let validated;
    try {
      validated = validateTaskOutput(task, structuredClone(output), input);
    } catch {
      counters[reader].invalid += 1;
      throw Object.assign(new Error('reply invalid'), { code: 'reply_invalid' });
    }
    return { output: validated, metadata: { calls: 1, inputTokens: 0, outputTokens: 0, costUsd: 0, provider: 'agent' } };
  };
}

const WRITE_CONFLICT_REASONS = new Set(['late_reader', 'group_changed']);

const failedEntry = (document, reason, extra = {}) => ({
  fss_version_id: document?.fss_version_id ?? null, document_sha256: document?.document_sha256 ?? null, outcome: 'failed', reason, ...extra,
});

function validHeader(document) {
  return isObject(document) && document.format === EXPORT_FORMAT && validVersionId(document.fss_version_id) && typeof document.document_sha256 === 'string'
    && SHA256.test(document.document_sha256) && Array.isArray(document.pages) && document.pages.length > 0
    && document.pages.every(page => isObject(page) && Number.isInteger(page.page_number) && page.page_number >= 1 && typeof page.text === 'string'
      && typeof page.page_sha256 === 'string' && SHA256.test(page.page_sha256))
    && new Set(document.pages.map(page => page.page_number)).size === document.pages.length
    && Array.isArray(document.chunks);
}

/**
 * Imports one exported document: strip, rule read, model readers from the reply files, checkRow, agree and (only with a repository) one
 * recordReads call. `repository: null` is a dry run. Returns one summary entry; a stop of either reader fails the whole document with no rows.
 */
export async function importDocument({ document, replies, repository }) {
  if (!validHeader(document)) return failedEntry(document, 'export_invalid');
  const versionId = document.fss_version_id;
  const documentSha = document.document_sha256;
  // PINNED adapter (design S1b): the exact pack shape checkRow, readRuleTerms and fragmentPages read.
  const sourcePages = document.pages.map(page => ({ pageNumber: page.page_number, text: page.text, pageSha256: page.page_sha256 }));
  const packDocument = { sha256: documentSha, sourcePages };
  const pack = { facts: [], documents: [packDocument] };
  const base = { fss_version_id: versionId, document_sha256: documentSha };
  const dropped = {};
  const expected = { model_a: 0, model_b: 0 };
  for (const chunk of document.chunks) if (MODEL_READERS.includes(chunk?.reader)) expected[chunk.reader] += 1;
  const counters = { model_a: { invalid: replies?.invalid?.model_a ?? 0 }, model_b: { invalid: replies?.invalid?.model_b ?? 0 } };
  const replySummary = () => Object.fromEntries(MODEL_READERS.map(reader => [reader, {
    expected: expected[reader], found: replies?.byReader?.[reader]?.size ?? 0, invalid: counters[reader].invalid,
  }]));
  const empty = {
    ...base, rows: { rule: 0, model_a: 0, model_b: 0 }, groups: 0, agree: { 1: 0, 2: 0, 3: 0 }, conflicting: 0, fragments_dropped: { page_unsplittable: 0 },
    gate_refused: 0, replies: replySummary(), terms_dropped: 0, dropped: {}, page_sha_recompute_mismatch: 0, inserted: 0, repeated: 0,
    regulator: { exact: 0, marked: 0, codes: [] },
  };
  const pageShaMismatch = sourcePages.filter(page => sha256Hex(page.text) !== page.pageSha256).length;

  // S5: any instruction-shaped line quarantines the whole document, whatever the export said.
  if (document.quarantined === true || sourcePages.some(page => stripInstructionLines(page.text).stripped > 0)) {
    return { ...empty, outcome: 'quarantined', batch: null, page_sha_recompute_mismatch: pageShaMismatch };
  }

  // S6, S7: rule reader.
  const ruleRows = [];
  const checkAll = (candidates, bucket) => {
    for (const candidate of candidates ?? []) {
      const checked = checkRow(candidate, { document: packDocument, fssVersionId: versionId });
      if (checked?.row) bucket.push(checked.row);
      else dropReason(dropped, checked?.reason ?? 'check_failed');
    }
  };
  const rule = readRuleTerms({ pack, documentSha256: documentSha });
  for (const item of rule.dropped ?? []) dropReason(dropped, item.reason);
  checkAll(rule.candidates, ruleRows);

  // S9: fragments (dropped pages are counted, never silent).
  const { fragments, dropped: fragmentDropped } = fragmentPages(sourcePages.map(page => ({ pageNumber: page.pageNumber, text: page.text })));
  const unsplittable = fragmentDropped.filter(item => item.reason === 'page_unsplittable').length;

  // S11, S12: both model readers from the reply files. Any stop fails the document and discards what was read before it.
  const call = fileBackedCall(replies ?? { byReader: { model_a: new Map(), model_b: new Map() } }, counters);
  const reads = {};
  for (const reader of MODEL_READERS) reads[reader] = await readModelTerms({ reader, fragments, call });
  const stoppedRead = MODEL_READERS.map(reader => reads[reader]).find(read => read.stopped !== null && read.stopped !== undefined);
  const termsDropped = MODEL_READERS.reduce((total, reader) => total + (reads[reader].counters?.terms_dropped ?? 0), 0);
  if (stoppedRead) {
    return { ...failedEntry(document, `stopped:${stoppedRead.stopped}`), replies: replySummary(), terms_dropped: termsDropped };
  }

  // S13: check the model candidates.
  const modelRows = { model_a: [], model_b: [] };
  for (const reader of MODEL_READERS) {
    for (const item of reads[reader].dropped ?? []) if (item.reason !== 'gate_refused') dropReason(dropped, item.reason);
    checkAll(reads[reader].candidates, modelRows[reader]);
  }

  // W3e: standard-clause match on the same document. It reads the document pages and the model candidates only to refuse a mark; it never
  // changes the reader rows, and its rows are stored (below) only next to an agreed document.
  const irdai = matchDocument({
    pages: document.pages,
    modelRows: [...(rule.candidates ?? []), ...MODEL_READERS.flatMap(reader => reads[reader].candidates ?? [])],
  });
  const irdaiResults = Object.values(irdai.codes);
  const markedResults = irdaiResults.filter(result => result.marked === true);

  // S15: agreement over all rows of the document.
  const allRows = [...ruleRows, ...modelRows.model_a, ...modelRows.model_b];
  // WHY: recordReads refuses an empty row list; a document with no surviving row has nothing to store.
  const agreed = allRows.length > 0 ? agree(allRows, { fssVersionId: versionId, documentSha256: documentSha }) : null;
  for (const [reason, count] of Object.entries(agreed?.stats?.dropped ?? {})) dropped[reason] = (dropped[reason] ?? 0) + count;
  const batch = agreed ? `w3c-${agreed.batch.slice(4)}` : null;
  const storedRows = (agreed?.groups ?? []).flatMap(group => group.rows);
  // When nothing else is stored (agreed is null) no regulator row is stored either; the entry still reports what the matcher found.
  if (agreed !== null) {
    for (const result of markedResults) {
      const row = regulatorRow({ fssVersionId: versionId, documentSha256: documentSha, result, catalogueVersion: TERM_CATALOGUE_VERSION });
      // WHY: the matcher's row carries value_json { kind: 'none' }, which the repository's value check refuses (it needs n, unit and per).
      storedRows.push({ ...row, value_json: { kind: 'none', n: null, unit: 'none', per: null } });
    }
  }
  const entry = {
    ...empty,
    batch,
    rows: { rule: ruleRows.length, model_a: modelRows.model_a.length, model_b: modelRows.model_b.length },
    groups: agreed?.stats?.groups ?? 0,
    agree: agreed?.stats?.agree ?? { 1: 0, 2: 0, 3: 0 },
    conflicting: agreed?.stats?.conflicting ?? 0,
    fragments_dropped: { page_unsplittable: unsplittable },
    gate_refused: reads.model_a.counters?.gate_refused ?? 0,
    replies: replySummary(),
    terms_dropped: termsDropped,
    dropped,
    page_sha_recompute_mismatch: pageShaMismatch,
    regulator: { exact: irdaiResults.filter(result => result.match === true).length, marked: markedResults.length, codes: markedResults.map(result => result.code).sort() },
  };
  if (repository === null || repository === undefined) return { ...entry, outcome: 'would_store' };
  if (storedRows.length === 0) return { ...entry, outcome: 'stored' };

  // S16: one transaction for the whole document (recordReads runs every group in one). Never replaceReads.
  try {
    const result = await repository.recordReads({ rows: storedRows, batch });
    return { ...entry, outcome: result.inserted === 0 && result.repeated > 0 ? 'repeated' : 'stored', inserted: result.inserted, repeated: result.repeated };
  } catch (error) {
    if (error?.code !== 'PRODUCT_TERMS_INVALID') throw error;
    return { ...failedEntry(document, WRITE_CONFLICT_REASONS.has(error.reason) ? 'write_conflict' : 'write_refused'), batch, replies: replySummary() };
  }
}
