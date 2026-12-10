// Deterministic clause answer for chat (no model, no provider). Given a question and candidate wording clauses it picks the best
// sentence window, or says nothing when no clause carries the question's content terms. Retrieval aid only: it never states
// eligibility or money; the text it returns is verbatim wording from a clause. Wording of the fixed sentences is DRAFT, FOR LEGAL REVIEW.

export const NOT_IN_DOCUMENTS_TEXT = 'I did not find this in the policy documents you uploaded, so I cannot confirm it from them.';
export const MAX_WINDOW_CHARS = 280;
const RELEVANCE_FLOOR = 0.5;
// Copy of PED_PART (story-focus.js) and lastAsk (verdict-question.js): both modules import this one and read WEAK while loading, so importing them here
// makes the load order a cycle that fails with "Cannot access 'WEAK' before initialization". tests/chat-story-part-floor-652.test.mjs pins both copies.
const STORY_PED_PART = 'pre-existing waiting period';
const lastSentence = question => String(question ?? '').normalize('NFKC').split(/(?<=[.?!])\s+/).map(part => part.trim()).filter(Boolean).at(-1) ?? '';

// Words that name nothing in a policy (question frame, generic insurance talk). Not content terms.
export const STOPWORDS = new Set(`a an and are as at be been being by can could do does did for from has have had how i if in is it its me my of on or our
policy policies plan that the their there this to was were what when where which who whom will with would you your am any get give gets
cover covered covers coverage covering limit limits cap caps capped ceiling amount much many applicable apply applies applied charge charges above below
about under over per each every other tell say says said mean means please also than then these those them they some such so not no yes
include included includes insurer insurance claim claims eligible eligibility allowed allow
pay pays paid whole long fast take must before after rupee rupees rs percentage percent spend define defined defines definition number total full
earn earns want know need needs like happen happens
kab tak hai hain kya kitna kitni kitne ka ki ke mera meri mere nahi
`.split(/\s+/).filter(Boolean));

// Frame words that appear in most policies: they never decide relevance alone. A question needs its specific (other) terms to match.
export const WEAK = new Set(['wait', 'period', 'treatment', 'year', 'day', 'month', 'week', 'hour', 'last', 'time', 'benefit', 'expense', 'cost', 'procedure', 'condition', 'paid', 'much', 'section', 'insur', 'person', 'hospital', 'stay', 'injury', 'risk', 'oral']);

// Insurance vocabulary folded to one canonical token on both the question and the clause text. Generic domain terms, not tied to one policy.
const CANON = Object.freeze([
  // "pre and post hospitalisation" names both benefits (G5); a line that prints either one is a candidate.
  [/\bpre\s*(?:and|&|\/|or)\s*post[-\s]?hospitali[sz]ations?\b/g, 'prehospitalisation posthospitalisation'],
  [/\bpre[-\s]?hospitali[sz]ation\b/g, 'prehospitalisation'],
  [/\bpost[-\s]?hospitali[sz]ation\b/g, 'posthospitalisation'],
  [/\bco[-\s]?pay(?:ment)?s?\b/g, 'copayment'],
  [/\bpre[-\s]?existing(?:\s+(?:diseases?|conditions?|illness(?:es)?))?\b|\bpeds?\b/g, 'preexisting'],
  [/\broom[\s\-/]*(?:,\s*|and\s+)?(?:rent|charges?|tariff|cap|limit|boarding|categor(?:y|ies))s?\b/g, 'roomrent'],
  [/\b(?:single|private|shared|sharing|twin|deluxe|standard|ac|a\/c|air[-\s]?conditioned)(?:\s+(?:single|private|shared|sharing|twin|deluxe|standard|ac|a\/c|air[-\s]?conditioned)){0,2}\s+rooms?\b/g, 'roomrent'],
  [/\bcosmetic\b|\baesthetic\b|\bplastic\b/g, 'cosmetic'],
  [/\bdomiciliary(?:\s+hospitali[sz]ations?)?\b|\b(?:home|house)\s+(?:care\s+)?(?:treatments?|hospitali[sz]ations?|nursing)\b|\btreatments?\s+at\s+home\b/g, 'domiciliary'],
  [/\bhospitali[sz]ations?\b|\bhospitali[sz]ed\b/g, 'hospitalisation'],
  // A caesarean is one benefit however it is spelt; "C-section" must not fall apart into "c" and "section" (G3).
  [/\bc[-\s]?sections?\b|\b(?:caesarean|cesarean|caesarian)(?:\s+sections?)?\b/g, 'csection'],
  [/\b(?:knee|hip|joint)\s+replacements?\b/g, 'jointreplacement'],
  [/\bchemo(?:therapy)?\b/g, 'chemotherapy'],
  [/\balcohol(?:ism|ic)?(?:\s+(?:abuse|use|consumption|addiction|dependence))?\b|\bsubstance\s+abuse\b|\bdrug\s+abuse\b|\baddiction\b/g, 'alcohol'],
  [/\b(?:what|which)\s+(?:type\s+of\s+|kind\s+of\s+)?rooms?\b/g, 'roomrent'],
  [/\bcheck[-\s]?ups?\b|\bhealth\s+check\b/g, 'checkup'],
  // A bare "room" is NOT room rent ("consultation room", "non-availability of room"): only the phrases above fold to it.
  [/\bdoctors?\s+visits?\b|\bconsult\w*/g, 'consultation'],
  [/\bsubmi(?:t|ts|tted|ssion|ssions)\b/g, 'submit'],
  [/\bcancel\w*/g, 'cancellation'],
  [/\bday[-\s]?care\b/g, 'daycare'],
  [/\bnon[-\s]?medical\b|\bconsumables?\b/g, 'nonmedical'],
  [/\bintensive\s+care\b|\bicu\b/g, 'icu'],
  [/\bsum\s+insured\b|\bcover(?:age)?\s+amount\b/g, 'suminsured'],
  [/\bayush\b|\bayurved\w*|\bhomeopath\w*|\bunani\b/g, 'ayush'],
  [/\bweight[-\s]?(?:loss|control|management)\b|\bbariatric\b|\bobesity\b/g, 'weightloss'],
  [/\beyesight\b|\brefractive\b|\blasik\b|\bspectacles?\b/g, 'eyesight'],
  [/\bmaternity\b|\bchildbirth\b|\bdelivery\b|\bpregnan\w*/g, 'maternity'],
  [/\binfertil\w*|\bivf\b|\bassisted\s+reproduction\b/g, 'infertility'],
  [/\bdental\b|\bteeth\b|\btooth\b/g, 'dental'],
  [/\boutpatient\b|\bopd\b/g, 'outpatient'],
  [/\bself[-\s]?(?:inflicted|harm|injur\w*)\b|\bintentional\s+self\b|\bsuicid\w*/g, 'selfharm'],
  [/\bnuclear\b|\bwar\b/g, 'war'],
  [/\bexpire[sd]?\b|\bexpiry\b|\bend\s+date\b|\bvalid\s+until\b|\bvalid(?:ity)?\b/g, 'policyend'],
  [/\bintimat\w*|\binform\b/g, 'notify'],
  [/\bnotif\w*/g, 'notify'],
  [/\bcumulative\s+bonus\b|\bno[-\s]?claim\s+bonus\b|\bncb\b|\bclaim[-\s]?free\b/g, 'bonus'],
  [/\bre-?store\w*|\brecharge\b|\breinstat\w*|\breload\b/g, 'restoration'],
  [/\bsub[-\s]?limits?\b/g, 'sublimit'],
]);

// Surface words added to the retrieval query so a clause that prints the other word is still a candidate.
const EXPANSIONS = Object.freeze({
  cosmetic: 'aesthetic plastic cosmetic', preexisting: 'pre-existing', copayment: 'co-payment', roomrent: 'room rent room charges',
  weightloss: 'weight-loss bariatric obesity', eyesight: 'refractive eyesight', maternity: 'maternity delivery childbirth',
  prehospitalisation: 'pre-hospitalisation before admission', posthospitalisation: 'post-hospitalisation after discharge', csection: 'caesarean cesarean maternity delivery',
  chemotherapy: 'chemotherapy day care radiotherapy', jointreplacement: 'joint replacement knee replacement specific waiting period', domiciliary: 'domiciliary hospitalisation treatment at home',
  selfharm: 'self-inflicted intentional self-injury suicide', alcohol: 'alcohol alcoholism substance abuse', war: 'war invasion hostilities nuclear radiation',
  policyend: 'policy period end date expiry validity',
});

const EXCLUSION = /\b(?:excluded|exclusions?|not\s+(?:covered|payable|admissible|eligible)|shall\s+not\s+be\s+(?:liable|payable)|we\s+will\s+not\s+(?:pay|cover)|no\s+cover)\b/i;

/** True when a wording text says something is excluded or not payable. */
export const isExclusionText = text => EXCLUSION.test(String(text ?? ''));

export function canonical(text) {
  let out = String(text ?? '').normalize('NFKC').toLowerCase();
  for (const [pattern, token] of CANON) out = out.replace(pattern, ` ${token} `);
  // One spelling for -ise/-ize words ("authorization" and "authorisation"), so a question and a clause never miss on spelling (G5).
  return out.replace(/\b(\p{L}{3,}?)iz(ation|ations|ing|ed|e|es)\b/gu, '$1is$2');
}

function stem(word) {
  let w = word;
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith('es')) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  return w.length > 4 && w.endsWith('e') ? w.slice(0, -1) : w;
}

const wordsOf = text => canonical(text).match(/[\p{L}\p{N}]+/gu) ?? [];

/** The question's content terms: stems after stopwords and canonical insurance synonyms. Deduplicated. */
export function contentTerms(question) {
  const out = [];
  for (const raw of wordsOf(question)) {
    if (STOPWORDS.has(raw) || raw.length < 2) continue;
    const term = stem(raw);
    if (STOPWORDS.has(term) || out.includes(term)) continue;
    out.push(term);
  }
  return out;
}

/**
 * The question's own topic words for a plain "not found" sentence (G3): the words that name something, in the order asked, at most four, as asked
 * ("C-section", "dialysis"). Letters and hyphens only; '' when nothing names a topic.
 */
export function topicPhrase(question) {
  const words = String(question ?? '').normalize('NFKC').split(/\s+/).map(word => word.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '')).filter(word => /^[\p{L}][\p{L}-]{1,24}$/u.test(word));
  const kept = words.filter(word => { const lower = word.toLowerCase(); return !STOPWORDS.has(lower) && !WEAK.has(stem(lower)) && !WEAK.has(lower); });
  return kept.slice(0, 4).join(' ');
}

// Frame words of a plain value question. Kept apart from WEAK on purpose: WEAK also drives the retrieval relevance floor and the topic phrase, and this must not
// move retrieval. Generic words only, no plan wording: "after the policy starts"; who the question is about ("for my father": a fact is per policy, not per member,
// so these words add no content to look up); the quantifier "all" ("all my waiting periods" asks for every value, not for something beyond them); and Hinglish function words (kab, tak, hai ...) that the English router would have removed.
// R29-2: also read by insurer-wording-service.js, only to keep frame and member words from naming a wait-list row's topic.
export const RESIDUAL_FRAME = new Set(['start', 'begin', 'all',
  'father', 'mother', 'wife', 'husband', 'son', 'daughter', 'child', 'children', 'spouse', 'parent', 'member', 'family', 'me', 'my',
  'kab', 'tak', 'hai', 'hain', 'kya', 'ka', 'ki', 'ke', 'se', 'ko', 'ho', 'hoga', 'hogi', 'hota', 'hote'].flatMap(word => [word, ...contentTerms(word)]));

/**
 * Content terms of the question that the topic does not name: what the question asks beyond a stored fact's value.
 * coveredTexts: the fact labels, plain topic names and matched topic-rule words of the question's topics. Pure; generic words only (WEAK), no plan wording.
 */
export function residualTerms(question, coveredTexts) {
  const covered = new Set(coveredTexts.flatMap(text => contentTerms(text)));
  // WEAK holds unstemmed words ('expense'); the question's terms are stems ('expens'), so both forms count as weak.
  const weak = new Set([...WEAK].flatMap(word => [word, ...contentTerms(word)]));
  return contentTerms(question).filter(term => !covered.has(term) && !weak.has(term) && !RESIDUAL_FRAME.has(term));
}

/** Capitalised words inside the question (a place or a name, e.g. "Pune"): the clause must carry each of them or it does not answer. */
function requiredTerms(question) {
  const words = String(question ?? '').normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.slice(1).filter(word => /^[A-Z][a-z]{2,}$/.test(word)).map(word => stem(word.toLowerCase())).filter(term => !STOPWORDS.has(term));
}

/** The message plus surface synonyms, for the clause keyword search (so "aesthetic" finds a clause that says "cosmetic"). */
export function expandQuery(question) {
  const folded = ` ${wordsOf(question).join(' ')} `;
  const extra = Object.entries(EXPANSIONS).filter(([token]) => folded.includes(` ${token} `)).map(([, words]) => words);
  return extra.length ? `${question} ${extra.join(' ')}` : question;
}

function segmentsOf(text) {
  const segments = [];
  String(text ?? '').split('\n').forEach((line, lineIndex) => {
    for (const part of line.split(/(?<=[.;])\s+(?=[A-Z(])/)) {
      const trimmed = part.replace(/\s+/g, ' ').trim();
      if (trimmed) segments.push({ text: trimmed, lineIndex });
    }
  });
  return segments;
}

// True when the segment carries the question: at least half of all content terms and at least 60% of the specific (non-frame) ones.
function clears(terms, text) {
  const have = new Set(wordsOf(text).map(stem));
  // A question made only of frame words ("What are my waiting periods?") has no specific term: then every term decides.
  const specific = terms.filter(term => !WEAK.has(term));
  const strong = specific.length > 0 ? specific : terms;
  if (strong.length === 0) return false;
  const matched = terms.filter(term => have.has(term)).length;
  const strongMatched = strong.filter(term => have.has(term)).length;
  return matched / terms.length >= RELEVANCE_FLOOR && strongMatched / strong.length >= 0.6;
}

/** How far into the segment the first question term appears, ignoring a leading section number ("4.1.a"). A label-like segment ("Room Rent At Actuals") beats one that only mentions the term later ("Modification of Room Rent ... Discount"). */
function firstHit(terms, text) {
  const words = wordsOf(text.replace(/^\s*(?:#|\d+)(?:[.#]\w*)*\.?\s+/, '')).map(stem);
  const at = words.findIndex(word => terms.includes(word));
  return at === -1 ? Number.MAX_SAFE_INTEGER : at;
}

function scoreText(terms, text) {
  const have = new Set(wordsOf(text).map(stem));
  let matched = 0;
  for (const term of terms) if (have.has(term)) matched += 1;
  return matched;
}

/**
 * Rank key of a text for a question: how many distinct content terms it carries (higher first), then how early the first one appears
 * (lower first). Deterministic. Used to order lines that already cleared the relevance floor.
 */
export function relevanceRank(question, text) {
  const terms = contentTerms(question);
  return { matched: scoreText(terms, text), firstHit: firstHit(terms, text) };
}

/** A heading: at most five words, no digit, no sentence punctuation. */
export const isHeading = text => { const t = String(text ?? '').trim(); return t.length > 0 && t.split(/\s+/).length <= 5 && !/\d/.test(t) && !/[.:;]$/.test(t); };

const FUNCTION_WORDS = new Set(['the', 'of', 'a', 'an', 'to', 'in', 'and', 'or', 'is', 'be', 'for', 'by', 'on', 'as', 'at', 'with', 'any', 'such', 'that', 'this']);
const LIST_ROW = /^\s*\d+\s+[A-Z][^.]*\s\d+\s+[A-Z]/;

/**
 * True when a wording window is table, heading or template residue and not a sentence a person can read (G3): a heading or a very short
 * line, mostly capitals, a numeric table row, the same number twice, a phrase repeated back to back ("upto sum upto sum"), or a list row
 * ("3 Kidney failure ... 29 Cardiomyopathy"). Pure; the windows it keeps are still ranked by relevance.
 */
export function isNoisyWindow(text) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  const words = clean.split(' ').filter(Boolean);
  if (words.length < 6) return true;
  const sectionHead = /^(?:section\s+\w+|\d+(?:\.\d+)*\.?)\s/i.test(clean);
  if (sectionHead && words.length < 8) return true;
  const letters = clean.replace(/[^\p{L}]/gu, '');
  if (letters.length > 0 && clean.replace(/[^\p{Lu}]/gu, '').length / letters.length > 0.6) return true;
  const numeric = words.filter(word => /^[\d,.%]+$/.test(word));
  if (numeric.length / words.length > 0.3) return true;
  // R28-3: a percent is not the same number as a count or label ("1." and "1%" are not a repeat), so "%" stays in the key.
  const counts = new Map();
  for (const number of numeric.map(word => word.replace(/[,.]+$/, '')).filter(Boolean)) counts.set(number, (counts.get(number) ?? 0) + 1);
  if ([...counts.values()].some(count => count >= 2) ) return true;
  const lower = words.map(word => word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));
  for (let at = 0; at + 3 < lower.length; at += 1) {
    const [a, b, c, d] = lower.slice(at, at + 4);
    if (a && b && a === c && b === d && !(FUNCTION_WORDS.has(a) && FUNCTION_WORDS.has(b))) return true;
  }
  return LIST_ROW.test(clean);
}

const clip = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);

/** True when a passage text carries enough of the question's content terms. The floor for vector passages. */
export function clearsRelevanceFloor(question, text) {
  const terms = contentTerms(question);
  if (terms.length === 0) return false;
  return clears(terms, text);
}

/**
 * The non-weak content terms of the question sentence(s) of a story: the sentences ending "?", else the last sentence. A story's other sentences
 * ("my wife is pregnant") name topics the person did not ask about, so they never feed this set.
 */
export function askTermsOf(asked) {
  const sentences = String(asked ?? '').normalize('NFKC').split(/(?<=[.?!])\s+/).map(sentence => sentence.trim()).filter(Boolean);
  const questions = sentences.filter(sentence => /\?\s*$/.test(sentence));
  return new Set(contentTerms((questions.length ? questions : [lastSentence(asked)]).join(' ')).filter(term => !WEAK.has(term)));
}

/**
 * Floor for a story focus ("part one; part two", story-focus.js). A line clears it when it clears the whole focus, as before, or when one part clears it
 * and that part is the pre-existing waiting period part or shares a non-weak term with the ask sentence. A part that only names the story's background
 * (a pregnancy, an earlier surgery, a sum insured) must not admit an insurer line on its own: the person would be shown a quote about a topic they did not ask.
 */
export function clearsFocusFloor(focus, text, askTerms) {
  if (clearsRelevanceFloor(focus, text)) return true;
  const parts = String(focus ?? '').split('; ').map(part => part.trim()).filter(Boolean);
  if (parts.length < 2) return false;
  const asked = askTerms instanceof Set ? askTerms : new Set();
  return parts.some(part => (part === STORY_PED_PART || contentTerms(part).some(term => !WEAK.has(term) && asked.has(term))) && clearsRelevanceFloor(part, text));
}

/**
 * clauses: [{ id, documentId, page, text, kind?, sectionPath?, blockIndexes? }].
 * Returns null when no clause clears the relevance floor (the caller answers "unknown", no sources), else
 * { clause, text, excluded, page, blockIndex, matched, total } where `text` is the best sentence window (<= 280 chars).
 */
export function selectClauseAnswer({ question, clauses }) {
  const terms = contentTerms(question);
  if (terms.length === 0) return null;
  const required = requiredTerms(question);
  let best = null;
  for (const clause of clauses) {
    const segments = segmentsOf(clause.text);
    segments.forEach((segment, index) => {
      const matched = scoreText(terms, segment.text);
      if (matched < 1 || !clears(terms, segment.text)) return;
      if (required.length && scoreText(required, segment.text) < required.length) return;
      const first = firstHit(terms, segment.text);
      const better = !best || matched > best.matched || (matched === best.matched && (first < best.first || (first === best.first && segment.text.length < best.segment.text.length)));
      if (better) best = { clause, segments, index, segment, matched, first };
    });
  }
  if (!best) return null;
  let text = best.segment.text;
  const next = best.segments[best.index + 1];
  // A short matching sentence takes the next one as context when that one matches too; a long page is never pasted.
  if (next && text.length < 120 && scoreText(terms, next.text) > 0 && text.length + next.text.length + 1 <= MAX_WINDOW_CHARS) text = `${text} ${next.text}`;
  // A bare heading ("Premium Details (Rs)": a few words, no number, no sentence) says nothing alone: the line under it is its content.
  else if (isHeading(text) && next && text.length + next.text.length + 1 <= MAX_WINDOW_CHARS) text = `${text} ${next.text}`;
  text = clip(text, MAX_WINDOW_CHARS);
  const section = (best.clause.sectionPath ?? []).join(' ');
  const excluded = EXCLUSION.test(best.segment.text) || (/exclusion/i.test(section) && best.clause.kind === 'exclusion');
  const lines = String(best.clause.text ?? '').split('\n');
  const blocks = best.clause.blockIndexes ?? [];
  const blockIndex = blocks.length === lines.length ? blocks[best.segment.lineIndex] : (blocks[0] ?? null);
  return { clause: best.clause, text, excluded, page: best.clause.page ?? null, blockIndex: blockIndex ?? null, matched: best.matched, total: terms.length };
}

/** One question can carry several topics ("knee replacement, room rent limit, co-pay?"). Splits on question marks, commas, semicolons and "and"/"or"; a part with no content term is dropped. At most three parts. */
export function splitTopics(question, max = 3) {
  const parts = String(question ?? '').split(/\?|;|,|\s+(?:and|or|also|plus)\s+/i).map(part => part.trim()).filter(part => part && contentTerms(part).length > 0);
  return parts.length > 1 ? parts.slice(0, max) : [String(question ?? '')];
}

/**
 * Answers each topic of the question with its own best sentence window. A single-topic question gives the same one answer as
 * selectClauseAnswer. A topic with no clause above the relevance floor gives no answer; the others still do. The same clause window is not repeated.
 */
export function selectClauseAnswers({ question, clauses, max = 3 }) {
  const out = [];
  const seen = new Set();
  for (const topic of splitTopics(question, max)) {
    const picked = selectClauseAnswer({ question: topic, clauses });
    if (!picked) continue;
    const key = `${picked.clause.id ?? picked.clause.clauseId}|${picked.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(picked);
  }
  return out;
}

/** Like selectClauseAnswers, and also the topics of a multi-topic question that no clause answers (`missing`), so each one gets its own line. A one-topic question has no `missing`. */
export function selectTopicAnswers({ question, clauses, max = 3 }) {
  const topics = splitTopics(question, max);
  const answers = [];
  const missing = [];
  const seen = new Set();
  for (const topic of topics) {
    const picked = selectClauseAnswer({ question: topic, clauses });
    if (!picked) { if (topics.length > 1) missing.push(topic.replace(/\s+/g, ' ').trim().slice(0, 80)); continue; }
    const key = `${picked.clause.id ?? picked.clause.clauseId}|${picked.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    answers.push(picked);
  }
  return { answers, missing };
}

/** "What is not covered?" has no content term ("not" and "covered" are frame words): the answer is the leading lines of the exclusion clauses themselves (at most three, one window each). */
export function exclusionWindows(clauses, max = 3) {
  const picked = [];
  for (const clause of clauses) {
    if (clause.kind !== 'exclusion') continue;
    const text = clip(String(clause.text ?? '').replace(/\s+/g, ' ').trim(), MAX_WINDOW_CHARS);
    if (!text || picked.some(item => item.window === text)) continue;
    picked.push({ clause, window: text, excluded: true, blockIndex: clause.blockIndexes?.[0] ?? null });
    if (picked.length === max) break;
  }
  return picked;
}
