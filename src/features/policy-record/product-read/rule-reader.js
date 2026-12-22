// Rule reader for product terms (TPR S1, W3 B2): the free, model-free reader of one insurer document. It exists so that agreement has a
// reader that is independent of both models: it takes (A) FSS facts the insurer reviewed (`outcome: 'verified'` only, because an
// `unchecked` fact is itself a model reading and would turn one model into two readers) and (B) printed IRDAI exclusion codes whose
// position in their clause is trusted (head or tail layout). Candidates still go through checkRow like any model row.
//
// Pure module: no I/O, no clock. Source A yields nothing on today's published packs (parsePack downgrades every fact to `unchecked`,
// insurance-data/schemas.js); it is unit-tested with hand-built facts and starts to contribute the day FSS carries verified facts.
import { EXCL_CODE_TO_TERM_KEY, TERM_VALUE, termKeyFor } from '../../../contracts/policy-terms.js';
import { mapFssFacts } from '../../policy-facts/fss-fact-map.js';
import { clauseSegments } from '../../insurance-rules/clause-verdict.js';
import { codeTokens } from './anchor-check.js';

const QUOTE_REACH = 200;
const NONE_VALUE = Object.freeze({ kind: 'none', n: null, unit: TERM_VALUE.unitByKind.none, per: null });

// What each mapped FSS fact becomes (spec 7). `per` is part of the answer key, so it is fixed here and never guessed from the quote.
const FACT_PLAN = Object.freeze({
  room_rent_limit: { termKey: 'limit.room_rent', status: 'covered_with_limit', build: value => ({ kind: 'amount', n: value.amountMinor, per: 'day' }) },
  copay_percent: { termKey: 'share.copay', status: 'covered_with_limit', build: value => ({ kind: 'percent_of_claim', n: value.bp, per: 'claim' }) },
  waiting_initial: { termKey: 'wait.initial', status: 'covered_after_wait', build: (value, original) => durationValue(original, null) },
  waiting_ped: { termKey: 'wait.ped', status: 'covered_after_wait', build: (value, original) => durationValue(original, null) },
  pre_hospitalisation_days: { termKey: 'cover.pre_hosp', status: 'covered_with_limit', build: (value, original) => durationValue(original, 'claim') },
  post_hospitalisation_days: { termKey: 'cover.post_hosp', status: 'covered_with_limit', build: (value, original) => durationValue(original, 'claim') },
  free_look_period: { termKey: 'admin.free_look', status: 'covered_with_limit', build: (value, original) => durationValue(original, null) },
  day_care_covered: { termKey: 'cover.daycare', status: null, build: () => NONE_VALUE },
});

// The printed unit is kept, never converted to days: "3 years" and "36 months" are one answer, "1095 days" would split them.
function durationValue(original, per) {
  const part = Array.isArray(original) ? original[0] : null;
  if (!part || !Number.isInteger(part.amount)) return null;
  if (part.unit === 'day') return { kind: 'days', n: part.amount, per };
  if (part.unit === 'month') return { kind: 'months', n: part.amount, per };
  if (part.unit === 'year') return { kind: 'months', n: part.amount * 12, per };
  return null;
}

const withUnit = value => ({ kind: value.kind, n: value.n, unit: TERM_VALUE.unitByKind[value.kind], per: value.per ?? null });

/** Source A: verified FSS facts with an evidence quote on this document. Returns candidates. */
function factCandidates(pack, documentSha256) {
  const out = [];
  const verified = (pack?.facts ?? []).filter(fact => fact?.outcome === 'verified');
  for (const mapped of mapFssFacts(verified)) {
    if (mapped.unchecked) continue;
    const plan = FACT_PLAN[mapped.factKey];
    const resolved = termKeyFor(mapped.factKey);
    if (!plan || !resolved?.termKey || resolved.termKey !== plan.termKey) continue;
    const evidence = (mapped.fact.evidence ?? []).find(item => item.sha256 === documentSha256 && typeof item.quote === 'string' && item.quote.length > 0);
    if (!evidence) continue;
    const built = plan.build(mapped.value, mapped.value.original);
    if (built === null) continue;
    const status = plan.status ?? (mapped.value.value === true ? 'covered' : 'not_covered');
    out.push({ reader: 'rule', term_key: plan.termKey, status, value: withUnit(built), conditions: [], page_number: evidence.pageNumber, quote: evidence.quote });
  }
  return out;
}

// The segment's first 200 characters cut at a word boundary (head) or its last 200 (tail); the quote must still hold the code.
function codeQuote(segment, layout, number) {
  let quote = segment;
  if (segment.length > QUOTE_REACH) {
    if (layout === 'head') {
      const cut = segment.slice(0, QUOTE_REACH);
      quote = cut.slice(0, Math.max(cut.lastIndexOf(' '), 1)).trim();
    } else {
      const cut = segment.slice(segment.length - QUOTE_REACH);
      const space = cut.indexOf(' ');
      quote = (space === -1 ? cut : cut.slice(space + 1)).trim();
    }
  }
  return new RegExp(`\\bExcl\\s?${number}\\b`, 'i').test(quote) ? quote : null;
}

/** Source B: IRDAI codes 04 to 18 printed at the head or tail of their clause. Codes 01 to 03 are waits and come from facts. */
function codeCandidates(pack, documentSha256) {
  const candidates = [];
  const dropped = [];
  const document = (pack?.documents ?? []).find(item => item.sha256 === documentSha256);
  for (const page of document?.sourcePages ?? []) {
    for (const segment of clauseSegments(page.text)) {
      // P35: a coded line that prints a buy-back or add-on phrase is an optional cover, not a plain exclusion.
      // Emitting not_covered here would count as a second agreeing reader against the correct optional_addon status.
      if (/\boptional\s+(?:[a-z-]+\s+){0,2}(?:cover|benefit)\b|\badd[\s-]?on\b|\bbuy[\s-]?back\b|\badditional\s+premium\b/i.test(segment)) continue;
      for (const token of codeTokens(segment)) {
        const termKey = EXCL_CODE_TO_TERM_KEY[token.number];
        if (!termKey?.startsWith('excl.')) continue;
        if (token.layout === 'loose') {
          dropped.push({ reason: 'excl_code_position', term_key: termKey, page_number: page.pageNumber });
          continue;
        }
        const quote = codeQuote(segment, token.layout, token.number);
        if (quote === null) continue;
        candidates.push({ reader: 'rule', term_key: termKey, status: 'not_covered', value: NONE_VALUE, conditions: [], page_number: page.pageNumber, quote });
      }
    }
  }
  return { candidates, dropped };
}

/**
 * Reads one document with the rules only. `pack` is a parsePack result; `documentSha256` picks the document.
 * Returns { candidates, dropped }: candidates go to checkRow, dropped are code tokens refused for their position.
 */
export function readRuleTerms({ pack, documentSha256 }) {
  const fromFacts = factCandidates(pack, documentSha256);
  const fromCodes = codeCandidates(pack, documentSha256);
  return { candidates: [...fromFacts, ...fromCodes.candidates], dropped: fromCodes.dropped };
}
