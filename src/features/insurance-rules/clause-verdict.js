import { contentTerms, WEAK } from './clause-answer.js';
import { FULL_ASK, lastAsk } from './verdict-question.js';

// EXCL9 (owner order 2026-12-03, overrides ADR 0045 D3 for this scope only): a code-owned Yes or No for a coverage question answered from one printed
// wording clause. Pure and closed: fixed word lists, no model, no I/O. Model text never reaches the decision; the caller passes only the printed clause
// text the answer rests on (a cited passage, a shown insurer line or the quote of a used fact) and the other lines the answer saw (for conflicts).
//
// Decided kinds (anything else is null, and the caller keeps today's Depends):
//   exclusion     an IRDAI-coded exclusion ("Code - Excl08") that carries every topic word of the question          -> not_covered
//   exception     the same, with a named carve-out ("unless ...", "except ...")                                        -> not_covered, reason names the exception
//   exception_hit the question names the carve-out itself ("plastic surgery after a burn")                             -> covered, reason names the condition
//   professional  a professional-only exclusion (Excl09 shape)                                                         -> not_covered, reason says amateur is not excluded
//                 (an amateur, hobby or recreational question -> covered, the same reason)
//   buy_back      a closed set of codes an optional cover can buy back (Excl18 maternity)                              -> not_covered, reason names the optional cover
//   benefit       a closed set of named benefit clauses (AYUSH, organ donor, domiciliary) printed as covered          -> covered (a printed limit is named)
// Waiting-period codes (Excl01-Excl03), a waiver or "not excluded" wording, a condition list, a sub-limit with no printed amount, two clauses that
// disagree, or a benefit line next to the exclusion all give null.

const EXCLUSION_CODE = /\bCode\s*[–—-]\s*Excl\s?(\d{2})\b/i;
const EXCLUSION_CODE_G = /\bCode\s*[–—-]\s*Excl\s?\d{2}\b/gi;
// WHY these three: Excl01-03 are the pre-existing, specified-disease and 30-day waits. They end; a wait never makes a flat No (constraint: waiting period stays Depends).
const WAITING_CODES = new Set(['01', '02', '03']);
// WHY a closed map: the optional cover that buys an exclusion back is product knowledge, not something code may read from free text. Verify the
// numbering against the IRDAI standard exclusions list before release. FOR LEGAL REVIEW: the cover names below are user-visible.
const BUY_BACK = Object.freeze({ 18: 'an optional maternity cover' });
// A question about an exclusion, a need, a wait, a limit or a process is not a yes/no coverage question for this rule (same list as yes-no-polarity.js).
const NOT_COVERAGE_ASK = /exclu|not\s+(covered|payable)|exception|need|wait|limit|how\s+(much|long)|pre-?auth|process|document|sub-?\s?limit|co-?pay|deductible/i;
// Frame words that name no topic: never enough on their own to tie a question to a clause (same stems as yes-no-polarity.js GENERIC).
const GENERIC = /^(?:treatment|expens|surg|hospitalis|exclu|payabl|wait|period|accident|injur|anything|cover|polic|claim|benefit|medical|procedure|drug)|^eye$/;
const FRAME = /^(treatment|expens|hospitalis|exclu|payabl|wait|period|anything|cover|polic|claim|benefit|medical|procedure|drug)/;
// A named exception: the words after it are the exception. Order matters: the earliest match in the clause wins.
const NAMED_EXCEPTION = /\bunless\b|\bexcept(?:ing)?\b|\bother\s+than\b|\bsave\s+(?:for|where)\b/i;
// A condition list or open condition: the exception cannot be named in one line, so no verdict.
// WHY the threshold words: "refractive error less than 7.5 dioptres" excludes only part of the topic; a flat No would overstate it.
const OPEN_CONDITION = /\bsubject\s+to\b|\bprovided\b|\bdoes\s+not\s+fulfil|\b(?:following|below|these|said)\s+conditions?\b|\bconditions?\s+(?:below|mentioned|specified|stated|laid|apply)\b|\bonly\s+if\b|\bhowever\b|\bin\s+accordance\b|\bas\s+per\b|\bless\s+than\b|\bmore\s+than\b|\bbelow\b|\babove\b|\bexceed\w*|\bwithin\b|\buntil\b|\bafter\b/i;
// The clause says the exclusion does not apply, was waived or is bought back: never read as an exclusion.
const WAIVED = /\bnot\s+(?:be\s+)?(?:excluded|applicable)\b|\b(?:shall|will|does)\s+not\s+apply\b|\bwaived?\b|\bdeleted\b|\bbuy[\s-]?back\b|\bbought\s+back\b|\bnotwithstanding\b|\bshall\s+be\s+(?:covered|payable)\b/i;
const PROFESSIONAL = /\bas\s+a\s+professional\b|\bprofessional\s+(?:participation|basis|sports?)\b/i;
const AMATEUR_ASK = /\bamateur\b|\bhobby\b|\brecreation(?:al)?\b|\bleisure\b|\bfor\s+fun\b|\bnon[-\s]?professional\b|\bholiday\b|\bvacation\b/i;
const AMATEUR_TERMS = /^(?:amateur|hobby|recreation|recreational|leisure|fun|non|professional|holiday|vacation)$/;
// Named benefit clauses: the question must name the benefit (ask) and the clause must print it (line). Closed list; every row needs corpus rows.
// FOR LEGAL REVIEW: the labels are user-visible.
const NAMED_BENEFITS = Object.freeze([
  { ask: /\bayush\b|ayurved|homo?eopath|\bunani\b|\bsiddha\b|naturopath/i, line: /\bayush\b|ayurved|\bunani\b|\bsiddha\b|homo?eopath/i, label: 'AYUSH treatment' },
  { ask: /\borgan\s+donors?\b/i, line: /\borgan\s+donors?\b/i, label: "an organ donor's treatment" },
  { ask: /\bdomiciliary\b/i, line: /\bdomiciliary\b/i, label: 'domiciliary hospitalisation' },
]);
const COVER_VERB = /\b(?:shall|will|we)\s+(?:indemnify|pay|cover|reimburse)\b|\b(?:is|are)\s+covered\b|\bcovers\b|\bshall\s+be\s+(?:covered|payable|reimbursed)\b/i;
// Anything here on a benefit line means the line does not say a plain "covered".
const BENEFIT_BLOCK = /\bnot\b|\bno\b|\bexclu|\bnor\b|\bexcept\b|\bunless\b|\bwaiting\b|\bsubject\s+to\b|\bprovided\b|\bonly\s+if\b|\bconditions?\b|\bco-?pay|\bdeductible\b/i;
const INPATIENT_ONLY = /\bonly\s+for\s+in-?\s?patient(?:\s+care|\s+treatment)?\b/i;
const LIMIT_WORD = /\bsub-?\s?limit|\bup\s?to\b|\blimited\s+to\b|\bmaximum\b|\bcapped\b|\bmax\.?\b/i;
const PRINTED_LIMIT = /(?:Rs\.?|INR|₹)\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:lakhs?|lacs?|crores?))?|\d+(?:\.\d+)?\s?%\s+of\s+(?:the\s+)?(?:sum\s+insured|SI)\b/i;
const EXCEPTION_MAX = 140;

// FOR LEGAL REVIEW: draft wording, not final. Never "you are not covered" or "your claim will be rejected"; the verdict is about what the wording says.
const at = (code, page) => `${code ? `Excl${code}` : ''}${code && page ? ', ' : ''}${page ? `page ${page}` : ''}`;
const paren = (code, page) => (code || page ? ` (${at(code, page)})` : '');
export const CLAUSE_REASONS = Object.freeze({
  exclusion: ({ code, page }) => `The insurer's wording lists this as a standard exclusion${paren(code, page)}.`, // FOR LEGAL REVIEW
  exception: ({ code, page, exception }) => `The insurer's wording lists this as a standard exclusion${paren(code, page)}, except "${exception}".`, // FOR LEGAL REVIEW
  exception_hit: ({ code, page, exception }) => `The insurer's wording excludes this kind of treatment${paren(code, page)}, but not "${exception}", which matches your question.`, // FOR LEGAL REVIEW
  professional: ({ code, page }) => `The insurer's wording excludes this only when it is done as a professional${paren(code, page)}; amateur participation is not excluded by this clause.`, // FOR LEGAL REVIEW
  buy_back: ({ code, page, cover, exception }) => `The insurer's wording lists this as a standard exclusion${paren(code, page)}${exception ? `, except "${exception}"` : ''}. It is covered only if your plan includes ${cover}.`, // FOR LEGAL REVIEW
  benefit: ({ page, label, limit }) => `The insurer's wording covers ${label}${limit}${page ? ` (page ${page})` : ''}.`, // FOR LEGAL REVIEW
});

const squash = text => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const carries = (text, terms) => { const have = new Set(contentTerms(text)); return terms.length > 0 && terms.every(term => have.has(term)); };

/** Splits one printed line into clauses at each exclusion code, so one cited window with three coded exclusions is read as three clauses. */
export function clauseSegments(text) {
  const clean = squash(text);
  const starts = [];
  let searchFrom = 0;
  for (const match of clean.matchAll(EXCLUSION_CODE_G)) {
    // WHY back to the previous sentence end: the heading ("Cosmetic or plastic Surgery:") is printed before the code and belongs to its clause.
    const before = clean.slice(searchFrom, match.index);
    const cut = Math.max(before.lastIndexOf('. '), before.lastIndexOf('; '));
    starts.push(cut >= 0 ? searchFrom + cut + 2 : searchFrom);
    searchFrom = match.index + match[0].length;
  }
  if (starts.length === 0) return clean ? [clean] : [];
  const out = [];
  // Text printed before the first coded clause is its own clause (a sentence about another topic never joins the coded one).
  if (starts[0] > 0) out.push(squash(clean.slice(0, starts[0])));
  starts.forEach((start, i) => out.push(squash(clean.slice(start, starts[i + 1] ?? clean.length))));
  // A code printed after its clause ("... consequences thereof. Code - Excl12") leaves a clause that is only the label: it joins the text before it.
  const merged = [];
  for (const piece of out.filter(Boolean)) {
    const label = EXCLUSION_CODE.test(piece) && contentTerms(piece.replace(EXCLUSION_CODE_G, ' ')).length < 3;
    if (label && merged.length > 0 && !EXCLUSION_CODE.test(merged.at(-1))) merged[merged.length - 1] = `${merged.at(-1)} ${piece}`;
    else merged.push(piece);
  }
  return merged;
}

// The verbatim exception after the carve-out word, up to the end of its sentence, cut at a word boundary. Null when it is too thin to name.
function exceptionAfter(clause, match) {
  const tail = clause.slice(match.index + match[0].length).split(/(?<=[.;])\s|[;]$/)[0].replace(/[.;,:\s]+$/, '').trim();
  if (/:$/.test(tail) || contentTerms(tail).filter(term => !WEAK.has(term)).length < 2) return null;
  if (tail.length <= EXCEPTION_MAX) return tail;
  const cut = tail.slice(0, EXCEPTION_MAX);
  return `${cut.slice(0, cut.lastIndexOf(' ')).replace(/[,;:\s]+$/, '')}...`;
}

// Where the code sits tells which text it labels. Head: "Heading: Code - Excl08: text" or "(Code- Excl08) text". Tail: the clause ends with the code.
// Anything else ("... thereof. Code - Excl12 Treatments received in spas ...") is a code the line windowing moved next to another clause: never trusted.
function codeLayout(clause, match) {
  const after = clause.slice(match.index + match[0].length);
  if (/^\s*\)?\s*[:\-–—]/.test(after) || /\(\s*$/.test(clause.slice(0, match.index))) return 'head';
  return after.replace(/[\s).;:]+/g, '') === '' ? 'tail' : 'loose';
}

function readExclusion(clause, { terms, all, amateur }) {
  const match = EXCLUSION_CODE.exec(clause);
  const code = match?.[1];
  if (!code || !carries(clause, terms)) return null;
  if (codeLayout(clause, match) === 'loose') return { undecided: true };
  if (WAITING_CODES.has(code) || WAIVED.test(clause)) return { undecided: true };
  if (PROFESSIONAL.test(clause)) return amateur ? { verdict: 'covered', kind: 'professional', code } : { verdict: 'not_covered', kind: 'professional', code };
  if (amateur) return { undecided: true };
  const named = NAMED_EXCEPTION.exec(clause);
  const open = OPEN_CONDITION.exec(clause);
  // An open condition before (or without) a named exception: the exception cannot be named in one line.
  if (open && (!named || open.index < named.index)) return { undecided: true };
  // The question must be about the excluded topic itself: a topic word printed before the carve-out. WHY: "Is cancer treatment covered?" carries "Cancer" only
  // from Excl08's exception ("reconstruction following ... Cancer"); that exception says nothing about cancer treatment in general.
  const head = new Set(contentTerms(named ? clause.slice(0, named.index) : clause));
  if (!terms.some(term => head.has(term))) return null;
  if (named) {
    const exception = exceptionAfter(clause, named);
    if (!exception) return { undecided: true };
    // The asked case may be the exception itself: a question topic word printed after the carve-out word.
    const after = new Set(contentTerms(clause.slice(named.index + named[0].length)));
    const before = new Set(contentTerms(clause.slice(0, named.index)));
    const hit = all.some(term => !FRAME.test(term) && !WEAK.has(term) && after.has(term) && !before.has(term));
    if (hit) return { verdict: 'covered', kind: 'exception_hit', code, exception };
    if (Object.hasOwn(BUY_BACK, Number(code))) return { verdict: 'not_covered', kind: 'buy_back', code, exception, cover: BUY_BACK[Number(code)] };
    return { verdict: 'not_covered', kind: 'exception', code, exception };
  }
  if (Object.hasOwn(BUY_BACK, Number(code))) return { verdict: 'not_covered', kind: 'buy_back', code, cover: BUY_BACK[Number(code)] };
  return { verdict: 'not_covered', kind: 'exclusion', code };
}

function readBenefit(clause, { ask, terms }) {
  if (EXCLUSION_CODE.test(clause) || !carries(clause, terms)) return null;
  // A "fully covered" ask needs the whole bill: a benefit line never says that (the schedule may hold a sub-limit or co-payment).
  if (FULL_ASK.test(ask)) return { undecided: true };
  const benefit = NAMED_BENEFITS.find(item => item.ask.test(ask) && item.line.test(clause));
  if (!benefit || !COVER_VERB.test(clause)) return null;
  const rest = clause.replace(INPATIENT_ONLY, ' ');
  if (BENEFIT_BLOCK.test(rest)) return { undecided: true };
  let limit = '';
  if (LIMIT_WORD.test(clause)) {
    const printed = PRINTED_LIMIT.exec(clause);
    // A sub-limit with no printed amount ("up to the Sub-limit specified in the Policy Schedule") is unclear: no verdict.
    if (!printed) return { undecided: true };
    limit = `, up to ${printed[0]}`;
  }
  const inpatient = INPATIENT_ONLY.test(clause) ? ', for in-patient care only' : '';
  const anchor = benefit.line.exec(clause)[0];
  return { verdict: 'covered', kind: 'benefit', label: benefit.label, limit: `${inpatient}${limit}`, anchor };
}

/**
 * question: the person's question (its last sentence is read).
 * evidence: [{ text, page, tier, factId?, value? }] the printed clauses the answer rests on (cited passages, shown lines, quotes of used facts).
 * context:  [{ text, excluded? }] every other line the answer saw; a benefit line for an excluded topic (or an exclusion for a benefit) means no verdict.
 * Returns null, or { verdict: 'covered' | 'not_covered', kind, reason, code, page, tier, factId, clause, anchor }.
 */
export function clauseVerdict({ question, evidence = [], context = [] }) {
  const ask = lastAsk(question);
  if (!ask || NOT_COVERAGE_ASK.test(ask)) return null;
  const amateur = AMATEUR_ASK.test(ask);
  const all = contentTerms(ask).filter(term => !(amateur && AMATEUR_TERMS.test(term)));
  const terms = all.filter(term => !GENERIC.test(term) && !WEAK.has(term));
  if (terms.length === 0) return null;
  // "Is cosmetic surgery fully covered?": an exclusion is still an exclusion, so the full-bill word is not a topic word for it.
  const exclusionTerms = terms.filter(term => !/^(?:full|fully|whole|entire|complete)$/.test(term));
  if (exclusionTerms.length === 0) return null;
  const decided = [];
  for (const item of Array.isArray(evidence) ? evidence : []) {
    // WHY: a verdict is only as good as the page the person can open; a clause with no page never decides.
    if (!Number.isInteger(item?.page) || item.page < 1) continue;
    for (const clause of clauseSegments(item?.text)) {
      const read = EXCLUSION_CODE.test(clause) ? readExclusion(clause, { terms: exclusionTerms, all, amateur }) : readBenefit(clause, { ask, terms });
      if (!read) continue;
      // A clause on the topic that code cannot read makes the whole answer undecided (fail closed, never pick the readable one).
      if (read.undecided) return null;
      // A stored fact whose own value says the opposite of its quote (an FSS "not covered" next to a benefit line) makes the answer undecided.
      if (typeof item.value === 'string' && (read.verdict === 'covered' ? /\bnot\s+covered\b|\bexclu/i : /\b(?:is|are)\s+covered\b/i).test(item.value)) return null;
      decided.push({ ...read, page: item.page, tier: item.tier, factId: typeof item.factId === 'string' ? item.factId : null, clause, anchor: read.anchor ?? `Excl${read.code}` });
    }
  }
  if (decided.length === 0) return null;
  if (decided.some(item => item.verdict !== decided[0].verdict)) return null;
  const hit = decided[0];
  // Another line on the same topic that says the opposite (a benefit line next to an exclusion, an exclusion next to a benefit): no verdict.
  for (const line of Array.isArray(context) ? context : []) {
    for (const clause of clauseSegments(line?.text)) {
      if (decided.some(item => item.clause === clause)) continue;
      const coded = EXCLUSION_CODE.test(clause);
      if (hit.verdict === 'not_covered' && !coded && !line.excluded && carries(clause, terms) && COVER_VERB.test(clause)) return null;
      if (hit.verdict === 'covered' && hit.kind === 'benefit' && (coded || line.excluded) && carries(clause, terms)) return null;
    }
  }
  const reason = CLAUSE_REASONS[hit.kind]({ code: hit.code, page: hit.page, exception: hit.exception, cover: hit.cover, label: hit.label, limit: hit.limit });
  return Object.freeze({ verdict: hit.verdict, kind: hit.kind, reason, code: hit.code ? `Excl${hit.code}` : null, page: hit.page, tier: hit.tier, factId: hit.factId, clause: hit.clause, anchor: hit.anchor });
}
