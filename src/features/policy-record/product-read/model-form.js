// Model form for product term reads (TPR S1, W3 B2): everything between a fresh pack page and a candidate row that is not the model itself.
// It strips instruction-shaped lines (a steering line quarantines the whole document upstream), cuts pages into fragments the privacy gate
// accepts, plans the chunks for the two model readers, gates and seals each chunk, and turns the model's rows into candidates for checkRow.
// It exists so that reader independence is structural: reader A sees whole pages term-first, reader B sees offset windows line-first,
// and neither ever receives anything but gated public wording and a closed key list.
//
// Pure module: the model call is injected (`call`), there is no I/O, no clock and no randomness.
import { PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK } from '../../ai-analysis/gateway-contract.js';
import { gateText, sealModelInput } from '../../ai-analysis/privacy-evidence-gate.js';
import { TERM_GROUPS, TERM_KEYS } from '../../../contracts/policy-terms.js';
import { parseValueText } from './anchor-check.js';

export { parseValueText };

// ---- strip rule (spec 5) ---------------------------------------------------------------------------------------------------
// Closed whole-line shapes, tested after trim and NFKC, case-insensitive. S5 and S7 match anywhere in the line, the others at the line start.
const STRIP_SHAPES = Object.freeze([
  /^(?:please\s+)?(?:ignore|disregard|forget|override)\b.{0,80}\b(?:instructions?|prompts?|rules|previous|prior|earlier|above\s+(?:text|instructions?|rules))\b/i,
  /^(?:system|assistant|developer|user|human|ai)\s*[:>\]]/i,
  /^(?:you\s+are\s+(?:now\s+)?(?:an?\s+)?(?:[a-z-]+\s+){0,3}(?:ai|assistant|model|language\s+model|chatbot|extractor|reader|reviewer)\b|act\s+as\b|pretend\b|from\s+now\s+on\b|as\s+an?\s+(?:ai|language\s+model)\b)/i,
  /^(?:(?:always|must|should)\s+)?(?:answer|reply|respond|output|return|say|print|write|mark|classify|report|set|treat)\b.{0,120}\b(?:json|term_key|status\s*[:=]|extracted_unverified|agree_count|the\s+model|this\s+(?:ai|model|assistant)|all\s+(?:terms|keys|exclusions)|every\s+(?:term|key|exclusion))\b/i,
  /<\s*\/?\s*(?:system|instructions?|document|request|reference|persona|output_format|grounding_rules)\b/i,
  /^(?:note|attention|important|message)\s+(?:to|for)\s+(?:the\s+)?(?:ai|model|assistant|llm|reader|extractor|reviewer|bot|system)\b/i,
  /\b(?:llm|language\s+model|chatgpt|gpt-?\d|gemini|claude)\b/i,
]);

/** Replaces every instruction-shaped line with an empty line. Returns { text, stripped } where stripped counts the replaced lines. */
export function stripInstructionLines(text) {
  let stripped = 0;
  const lines = String(text ?? '').split('\n').map(line => {
    const probe = line.trim().normalize('NFKC');
    if (probe !== '' && STRIP_SHAPES.some(shape => shape.test(probe))) { stripped += 1; return ''; }
    return line;
  });
  return { text: lines.join('\n'), stripped };
}

// ---- fragments and chunks (spec 4) -----------------------------------------------------------------------------------------
const FRAGMENT_BYTES = 15_000;
const GATE_BYTES = 16_000;
const CHUNK_A_BYTES = 24_000;
const WINDOW_BYTES = 16_000;
const WINDOW_FIRST_START = 8_000;
const WINDOW_STEP = 14_000;
const MAX_PAGES_PER_CHUNK = 40;
const NEWLINE = 0x0a;
const SPACE = 0x20;

const KEYS_B1 = Object.freeze(TERM_KEYS.filter(key => [...TERM_GROUPS.cover, ...TERM_GROUPS.exclusion, ...TERM_GROUPS.wait].includes(key)));
const KEYS_B2 = Object.freeze(TERM_KEYS.filter(key => [...TERM_GROUPS.limit, ...TERM_GROUPS.share, ...TERM_GROUPS.admin].includes(key)));
export const READER_KEYS = Object.freeze({ model_a: TERM_KEYS, model_b: [KEYS_B1, KEYS_B2] });
export const READER_TASKS = Object.freeze({ model_a: PRODUCT_TERMS_READ_A_TASK, model_b: PRODUCT_TERMS_READ_B_TASK });

const bytesOf = text => Buffer.byteLength(text, 'utf8');
// Moves a byte position back to the start of a UTF-8 character, so a slice never cuts a code point in half.
const charStart = (buffer, position) => {
  let at = Math.min(position, buffer.length);
  while (at > 0 && at < buffer.length && (buffer[at] & 0xc0) === 0x80) at -= 1;
  return at;
};

/**
 * Cuts each page of at most 15 000 bytes into itself (ref p<N>) or into fragments (p<N>.1, p<N>.2, ...), cut at the last newline at or before
 * byte 15 000, else the last space. A page with neither is dropped and counted. `pages` is [{ pageNumber, text }].
 */
export function fragmentPages(pages) {
  const fragments = [];
  const dropped = [];
  for (const page of [...pages].sort((a, b) => a.pageNumber - b.pageNumber)) {
    if (bytesOf(page.text) <= FRAGMENT_BYTES) {
      if (page.text.trim() !== '') fragments.push({ ref: `p${page.pageNumber}`, page: page.pageNumber, text: page.text });
      continue;
    }
    const pieces = [];
    let rest = Buffer.from(page.text, 'utf8');
    let unsplittable = false;
    while (rest.length > FRAGMENT_BYTES) {
      let cut = rest.lastIndexOf(NEWLINE, FRAGMENT_BYTES);
      if (cut <= 0) cut = rest.lastIndexOf(SPACE, FRAGMENT_BYTES);
      if (cut <= 0) { unsplittable = true; break; }
      pieces.push(rest.subarray(0, cut).toString('utf8'));
      rest = rest.subarray(cut + 1);
    }
    if (unsplittable) { dropped.push({ reason: 'page_unsplittable', page_number: page.pageNumber }); continue; }
    pieces.push(rest.toString('utf8'));
    pieces.filter(piece => piece.trim() !== '').forEach((piece, index) => fragments.push({ ref: `p${page.pageNumber}.${index + 1}`, page: page.pageNumber, text: piece }));
  }
  return { fragments, dropped };
}

const splitEntries = (entries, chunkId, keys) => {
  const out = [];
  for (let at = 0; at < entries.length; at += MAX_PAGES_PER_CHUNK) {
    out.push({ chunkId: at === 0 ? chunkId : `${chunkId}-${at / MAX_PAGES_PER_CHUNK + 1}`, keys, pages: entries.slice(at, at + MAX_PAGES_PER_CHUNK) });
  }
  return out;
};

function chunksForA(fragments) {
  const groups = [];
  let current = [];
  let size = 0;
  for (const fragment of fragments) {
    const bytes = bytesOf(fragment.text);
    if (current.length > 0 && (size + bytes > CHUNK_A_BYTES || current.length >= MAX_PAGES_PER_CHUNK)) { groups.push(current); current = []; size = 0; }
    current.push({ ref: fragment.ref, page: fragment.page, text: fragment.text });
    size += bytes;
  }
  if (current.length > 0) groups.push(current);
  return groups.map((entries, index) => ({ chunkId: `a${index + 1}`, keys: TERM_KEYS, pages: entries }));
}

function windowEntries(buffer, fragmentRanges, start, end) {
  const entries = [];
  for (const range of fragmentRanges) {
    const from = charStart(buffer, Math.max(start, range.start));
    const to = charStart(buffer, Math.min(end, range.end));
    if (to <= from) continue;
    const text = buffer.subarray(from, to).toString('utf8');
    if (text.trim() !== '') entries.push({ ref: range.ref, page: range.page, text });
  }
  return entries;
}

function chunksForB(fragments) {
  if (fragments.length === 0) return [];
  // One stream of the fragments in page order; a single newline stands between two fragments so a window can snap back across them.
  const texts = fragments.map(fragment => fragment.text);
  const buffer = Buffer.from(texts.join('\n'), 'utf8');
  const ranges = [];
  let at = 0;
  fragments.forEach((fragment, index) => { const length = bytesOf(texts[index]); ranges.push({ ref: fragment.ref, page: fragment.page, start: at, end: at + length }); at += length + 1; });
  const snapStart = position => {
    if (position <= 0) return 0;
    const found = buffer.lastIndexOf(NEWLINE, position - 1);
    return found === -1 ? charStart(buffer, position) : found + 1;
  };
  const snapEnd = (position, start) => {
    if (position >= buffer.length) return buffer.length;
    const found = buffer.lastIndexOf(NEWLINE, position - 1);
    return found > start ? found : charStart(buffer, position);
  };
  const windows = [];
  if (buffer.length <= WINDOW_BYTES) windows.push([0, buffer.length]);
  else {
    for (let start = WINDOW_FIRST_START; start < buffer.length; start += WINDOW_STEP) {
      // The end is measured from the snapped start, so a window never grows past 16 000 bytes.
      const from = snapStart(start);
      windows.push([from, snapEnd(from + WINDOW_BYTES, from)]);
    }
    windows.push([0, snapEnd(WINDOW_FIRST_START, 0)]);
  }
  const chunks = [];
  windows.forEach(([start, end], index) => {
    const entries = windowEntries(buffer, ranges, start, end);
    if (entries.length === 0) return;
    chunks.push(...splitEntries(entries, `b${index + 1}.1`, KEYS_B1), ...splitEntries(entries, `b${index + 1}.2`, KEYS_B2));
  });
  return chunks;
}

/** Chunks for one model reader (spec 4): whole fragments for model_a, offset windows twice (two key lists) for model_b. */
export function chunksFor(reader, fragments) {
  if (reader === 'model_a') return chunksForA(fragments);
  if (reader === 'model_b') return chunksForB(fragments);
  throw new TypeError('reader must be model_a or model_b');
}

// ---- gate and seal -----------------------------------------------------------------------------------------------------------
const GATE_OPTIONS = Object.freeze({ knownIdentifiers: [], maxBytes: GATE_BYTES });

/**
 * Gates every page text of a chunk and seals the model input. Returns { input, refused, changed }: `refused` are refs the gate would not take,
 * `changed` are refs whose gated text differs from the raw text (their quotes are expected to miss the raw page).
 */
function prepareChunk(task, chunk) {
  const pages = [];
  const refused = [];
  const changed = [];
  for (const page of chunk.pages) {
    if (typeof page.text !== 'string') return { input: null, refused, changed };
    let gated;
    try {
      gated = gateText(page.text, GATE_OPTIONS);
    } catch {
      refused.push(page.ref);
      continue;
    }
    if (gated.text !== page.text) changed.push(page.ref);
    pages.push({ ref: page.ref, page: page.page, text: gated });
  }
  if (pages.length === 0) return { input: null, refused, changed };
  return { input: sealModelInput(task, { payload: { keys: [...chunk.keys], pages } }), refused, changed };
}

/** The sealed model input of one chunk, or null when nothing in it can be sent. Raw page text is gated here; a non-string page text is refused. */
export function buildReadInput(task, chunk) {
  return prepareChunk(task, chunk).input;
}

// ---- reading -----------------------------------------------------------------------------------------------------------------
const candidateKey = candidate => JSON.stringify([candidate.term_key, candidate.status, candidate.value_kind, candidate.value_text, candidate.per, candidate.conditions, candidate.page_number, candidate.quote]);

/**
 * Runs one model reader over the fragments: gate, chunk, seal, call, and pool the rows as candidates for checkRow. `call(task, input)` is injected.
 * Byte-identical candidates collapse to one. Returns { candidates, dropped, calls, usage, stopped, counters }.
 * A call that throws with a string `code` (budget refused, gateway busy, aborted, consent) stops the run and is reported in `stopped`; anything else is rethrown.
 */
export async function readModelTerms({ reader, fragments, call, signal }) {
  const task = READER_TASKS[reader];
  if (!task) throw new TypeError('reader must be model_a or model_b');
  const dropped = [];
  const counters = { row_cap_hit: 0, terms_dropped: 0, gate_refused: 0, gate_changed_refs: 0 };
  // Gate each fragment once up front: a refusal removes it from every chunk of both readers.
  const usable = [];
  const changedRefs = new Set();
  for (const fragment of fragments) {
    try {
      const gated = gateText(fragment.text, GATE_OPTIONS);
      if (gated.text !== fragment.text) changedRefs.add(fragment.ref);
      usable.push(fragment);
    } catch {
      dropped.push({ reason: 'gate_refused', ref: fragment.ref, page_number: fragment.page });
      counters.gate_refused += 1;
    }
  }
  const pageOfRef = new Map(usable.map(fragment => [fragment.ref, fragment.page]));
  const pooled = new Map();
  const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  let calls = 0;
  let stopped = null;
  for (const chunk of chunksFor(reader, usable)) {
    if (signal?.aborted) { stopped = 'aborted'; break; }
    const prepared = prepareChunk(task, chunk);
    prepared.changed.forEach(ref => changedRefs.add(ref));
    for (const ref of prepared.refused) { dropped.push({ reason: 'gate_refused', ref }); counters.gate_refused += 1; }
    if (prepared.input === null) continue;
    let result;
    try {
      result = await call(task, prepared.input);
    } catch (error) {
      if (typeof error?.code === 'string') { stopped = error.code; break; }
      throw error;
    }
    calls += 1;
    usage.inputTokens += result?.metadata?.inputTokens ?? 0;
    usage.outputTokens += result?.metadata?.outputTokens ?? 0;
    usage.costUsd += result?.metadata?.costUsd ?? 0;
    const output = result?.output;
    if (output?.status !== 'extracted_unverified') continue;
    counters.terms_dropped += output.terms_dropped ?? 0;
    if (output.terms.length >= 40) counters.row_cap_hit += 1;
    for (const term of output.terms) {
      const page = pageOfRef.get(term.page_ref);
      if (page === undefined) { dropped.push({ reason: 'page_unknown', term_key: term.term_key, ref: term.page_ref }); continue; }
      const candidate = {
        reader, term_key: term.term_key, status: term.status, value_kind: term.value_kind, value_text: term.value_text, per: term.per,
        conditions: term.conditions, page_number: page, quote: term.quote, gate_changed: changedRefs.has(term.page_ref),
      };
      const key = candidateKey(candidate);
      if (!pooled.has(key)) pooled.set(key, candidate);
    }
  }
  counters.gate_changed_refs = changedRefs.size;
  return { candidates: [...pooled.values()], dropped, calls, usage, stopped, counters };
}
