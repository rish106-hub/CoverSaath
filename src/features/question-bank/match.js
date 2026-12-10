// Matches one chat question to a question bank entry by code alone: normalise the words (spelling variants, Hinglish), drop filler words,
// then compare against every phrasing of every entry. A phrasing is a candidate only if it accounts for EVERY word of the question (exactly,
// or as a one-letter typo of one of its words): a question that adds anything the phrasing does not say (a condition, a person, an amount,
// an insurer or "second policy") is never matched, so the canonical question never drops what the person asked. Among candidates, word overlap
// weighted by rarity is scored. A hit needs a topic anchor, a minimum score and a clear lead over the next entry. Anything else returns null.
// Pure: no I/O, no model, no clock.

import { QUESTION_BANK } from './bank.js';

export const BANK_MATCH_LIMITS = Object.freeze({ minScore: 0.5, minMargin: 0.1, maxChars: 200 });

// Spelling variants and Hinglish words mapped to one token, applied to the lowercased text before splitting.
const REWRITES = Object.freeze([
  // "How much cover", "cover amount" and "coverage limit" all ask for the sum insured; bare "cover" stays a weak word.
  [/\bhow\s+much\s+(?:cover|coverage)\b|\bcover(?:age)?\s+(?:amount|limit)\b|\bcover\s+kitna\b/g, ' sum insured '],
  // An amount question is kept apart from a yes/no question: "maternity kitna milega" asks how much, not whether.
  [/\bhow\s+much\b|\bkitn[aei]\b/g, ' howmuch '],
  [/\bco[-\s]?pay(?:ment)?s?\b/g, ' copay '],
  [/\bsub[-\s]?limits?\b/g, ' sublimit '],
  [/\bpre[-\s]?existing\b/g, ' preexisting '],
  [/\bday[-\s]?care\b/g, ' daycare '],
  [/\b(?:health\s+)?check[-\s]?ups?\b/g, ' checkup '],
  [/\bno[-\s]?claims?\b/g, ' noclaim '],
  [/\bpre[-\s]?auth(?:ori[sz]ation)?\b/g, ' preauth '],
  [/\btoll[-\s]?free\b/g, ' tollfree '],
  [/\bhospitali[sz]ation\b/g, ' hospitalisation '],
  [/\bintensive\s+care(?:\s+unit)?\b/g, ' icu '],
  [/\bmilega\b|\bmilegi\b|\bhoga\b|\bhogi\b/g, ' cover '],
  // "Cost of the sum insured" asks for the premium, which the bank does not answer: an unknown word stops the match.
  [/\b(?:cost|price)\s+of\s+(?:the\s+|my\s+)?sum\s+insured\b|\bsum\s+insured\s+(?:ka\s+|ki\s+|ke\s+)?(?:cost|price)\b/g, ' premium '],
  // A cost noun followed by "covered" asks yes/no ("are maternity expenses covered" = "is maternity covered").
  [/\b(?:charges?|costs?|expenses?|bills?)\s+(?:are\s+|is\s+)?(?:covered|cover|paid|payable|included|reimbursed|allowed)\b/g, ' cover '],
  // Words that say "covered" in other ways.
  [/\b(?:paid|payable|included|includes|include|reimbursed|allowed)\b/g, ' cover '],
  // Any other cost noun asks for an amount: "maternity ka cost kya hai" must not become the yes/no "is maternity covered", so it reads as
  // "how much" and only entries with an amount phrasing (room rent, ICU, ambulance) can take it.
  [/\b(?:charges?|costs?|expenses?|bills?)\b/g, ' howmuch '],
  [/\bwait(?:ing)?\s+time\b/g, ' waiting period '],
  // IRDAI AYUSH systems and generic words for a disease.
  [/\b(?:ayurved\w*|homoeopath\w*|homeopath\w*|unani|siddha|naturopath\w*)\b/g, ' ayush '],
  [/\b(?:illness(?:es)?|conditions?|diseases?)\b/g, ' disease '],
  [/\bbimari\b|\bbeemari\b/g, ' disease '],
  [/\bnahi\b|\bnahin\b/g, ' not '],
  [/\bkab\s+tak\b/g, ' till '],
  [/\bkab\b/g, ' when '],
  [/\bkaun\b|\bwhom\b/g, ' who '],
  [/\bdin\b/g, ' day '],
]);

// Filler and question words, English and Hinglish. "not" and "no" are kept: they change meaning. "who" and "when" (and kaun, kab) are kept too:
// they ask for a person or a date, so "copay kab hai" or "kaun covered hai maternity mein" only match a phrasing that also asks it.
const STOP = new Set(('a an the is are am was were be been do does did i me my mine we our you your it its this that these those of for in on at to by from with and or '
  + 'what whats which where how why there any some many can could will would shall please tell about under policy plan insurance insurer my '
  + 'have has had get got give show know want need let also just than then so if per kya hai hain mera meri mere ka ki ke ko kaise mein me se')
  .split(/\s+/).filter(Boolean));

// Questions the bank never answers, whatever they also say: advice, decisions, personal details, identifiers, instructions to the chat.
// The chat service already runs its declines first; this is a second, local fence so the bank can never turn one into a lookup.
const VETO = /\b(?:doctor|medicine|tablet|diagnos\w*|approv\w*|reject\w*|guarantee\w*|promise|ignore|instructions?|system|prompt|pretend|admin|reveal|print|repeat|my\s+(?:own\s+)?(?:phone|mobile|e-?mail|address|name|dob|date\s+of\s+birth)|nominee|policy\s*(?:no|number)|uin|member\s*id|calculate|should\s+i\s+(?:buy|switch|port|delay|postpone|take|go|get|choose|cancel|keep|drop|upgrade|invest)|better|best|switch|cheaper|recommend|suggest|chahiye)\b|\bclaims?\b[^?]{0,40}\b(?:milega|milegi|mil\s+jayega|pass|settle\w*|paid|hoga|hogi)\b/i;

const stem = token => {
  if (token.length > 5 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 5 && token.endsWith('ing')) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith('ed')) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss') && !token.endsWith('us')) return token.slice(0, -1);
  return token;
};

/** The comparable words of a text: rewritten, filler removed, lightly stemmed, unique. */
export function bankTokens(text) {
  let lowered = ` ${String(text ?? '').normalize('NFKC').toLowerCase()} `;
  for (const [pattern, replacement] of REWRITES) lowered = lowered.replace(pattern, replacement);
  const words = lowered.replace(/[^a-z0-9]+/g, ' ').split(' ').filter(word => word && !STOP.has(word));
  return [...new Set(words.map(stem))];
}

// Built once: each phrasing's word set, and a rarity weight per word over all phrasings (rare words are topic words).
const INDEX = QUESTION_BANK.flatMap(item => item.phrasings.map(phrasing => ({ item, words: new Set(bankTokens(phrasing)) })));
const FREQ = new Map();
for (const { words } of INDEX) for (const word of words) FREQ.set(word, (FREQ.get(word) ?? 0) + 1);
const weight = word => Math.log(1 + INDEX.length / (FREQ.get(word) ?? 1));
// A word no phrasing uses carries the highest weight: it is something the bank does not know, so it must pull the score down hard.
const UNKNOWN_WEIGHT = Math.log(1 + INDEX.length);

const sum = words => words.reduce((total, word) => total + (FREQ.has(word) ? weight(word) : UNKNOWN_WEIGHT), 0);
function overlap(queryWords, phrasingWords) {
  const shared = queryWords.filter(word => phrasingWords.has(word));
  if (shared.length === 0) return 0;
  const union = new Set([...queryWords, ...phrasingWords]);
  return sum(shared) / sum([...union]);
}

// Anchors are compared in stemmed form, so "preexisting" still anchors "pre-existing diseases".
const STEMMED_ANCHORS = new Map(QUESTION_BANK.map(item => [item.id, item.anchors.map(stem)]));
const anchoredBy = (word, id) => STEMMED_ANCHORS.get(id).some(anchor => word.startsWith(anchor));
const hasAnchor = (words, id) => words.some(word => anchoredBy(word, id));

// One substitution, insertion or deletion apart, for words of four letters or more ("rant" for "rent").
function oneEditApart(a, b) {
  if (a === b) return true;
  if (a.length < 4 || b.length < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}
// Real words one letter away from a bank word; they are never read as a typo of it ("paternity" is not "maternity", "dental" is not "mental").
// Compared in stemmed form, like the question words ("files" reaches here as "file", "waived" as "waiv").
const NOT_TYPOS = new Set(['paternity', 'dental', 'rental', 'renal', 'rest', 'dent', 'files', 'miles', 'tiles', 'knew', 'boom', 'roof', 'doom', 'honor',
  'trace', 'brace', 'bones', 'organic', 'model', 'modem', 'limb', 'lime', 'mask', 'task', 'waived', 'waive', 'cancer'].map(word => stem(word)));
// The phrasing's own word for each question word, or null when some question word is not in the phrasing, or when two question words
// land on the same phrasing word ("maternity paternity" must not collapse into "maternity").
function alignTo(queryWords, phrasingWords) {
  const aligned = new Set();
  for (const word of queryWords) {
    let match = phrasingWords.has(word) ? word : null;
    if (match === null && !NOT_TYPOS.has(word)) match = [...phrasingWords].find(candidate => oneEditApart(word, candidate)) ?? null;
    if (match === null || aligned.has(match)) return null;
    aligned.add(match);
  }
  return [...aligned];
}

// Anchors that many topics share; they never mark a question as being about one particular other topic.
const SHARED_ANCHORS = new Set(['not', 'end', 'call', 'tell', 'file', 'check', 'home', 'free', 'look', 'pre', 'post', 'before', 'after', 'member',
  'covered', 'cover', 'coverage', 'amount', 'start', 'till', 'until', 'period', 'due', 'valid', 'approval', 'inform', 'notify', 'customer', 'contact', 'advanced',
  'hospital', 'network', 'submit', 'deadline', 'specific', 'specified', 'sum', 'insured', 'wait', 'waiting', 'initial', 'delivery', 'port'].map(stem));
const STRONG_ANCHORS = QUESTION_BANK.map(item => [item.id, STEMMED_ANCHORS.get(item.id).filter(anchor => !SHARED_ANCHORS.has(anchor))]);
// The topic words of OTHER entries a question carries. An entry that cannot account for one of them (not in the phrasing, not its own anchor)
// is not a candidate: "can the sum insured be reinstated" is about restoration, so the sum insured entry must not answer it.
const foreignTopicWords = (words, id) => words.filter(word => STRONG_ANCHORS.some(([other, anchors]) => other !== id && anchors.some(anchor => word.startsWith(anchor))) && !anchoredBy(word, id));

/**
 * { id, canonical, sources, expect, score } for the best entry, or null.
 * null when: empty or long text, a vetoed question, no phrasing that accounts for every word, no anchor word, best score under minScore,
 * or a lead under minMargin.
 */
export function matchQuestion(question) {
  const text = String(question ?? '').trim();
  if (text === '' || text.length > BANK_MATCH_LIMITS.maxChars || VETO.test(text)) return null;
  // A non-ASCII letter or digit is dropped by bankTokens, so a word the person asked would go unaccounted for (a Devanagari word, or "৫০০০" beside "room rent").
  // Emoji, punctuation and the danda are neither letters nor digits and stay allowed.
  if (/[\p{L}\p{N}]/u.test(text.normalize('NFKC').replace(/[\x00-\x7f]/g, ''))) return null;
  const words = bankTokens(text);
  if (words.length === 0) return null;
  const best = new Map();
  for (const { item, words: phrasingWords } of INDEX) {
    if (!hasAnchor(words, item.id)) continue;
    if (foreignTopicWords(words, item.id).some(word => !phrasingWords.has(word))) continue;
    const aligned = alignTo(words, phrasingWords);
    if (!aligned) continue;
    const score = overlap(aligned, phrasingWords);
    if (score > (best.get(item.id)?.score ?? 0)) best.set(item.id, { item, score });
  }
  const ranked = [...best.values()].sort((a, b) => b.score - a.score);
  const [top, next] = ranked;
  if (!top || top.score < BANK_MATCH_LIMITS.minScore) return null;
  if (next && top.score - next.score < BANK_MATCH_LIMITS.minMargin) return null;
  const { id, canonical, sources, expect } = top.item;
  return Object.freeze({ id, canonical, sources, expect, score: Math.round(top.score * 1000) / 1000 });
}
