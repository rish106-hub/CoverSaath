// #844 D5: does a line of the person's own document say the opposite of the code Yes or No? Pure and closed: fixed word lists, no model, no database.
// Why it exists: the schedule printed "Maternity cover: Covered" while the same person's document printed "Maternity expenses are not covered.", and code
// said Yes. Code does not pick between two readings of the person's own papers: the verdict becomes Depends and both lines are shown.
//
// The reader is precise, not wide: a missed line leaves the answer as it was, a wrong hit takes a right answer away. A line counts only when
//   1. the benefit itself is the subject of the denial, in one sentence ("Maternity expenses are not covered", "We do not pay for childbirth"), or
//   2. the line is the benefit's own label with a closed No cell ("Maternity: Not covered"), or
//   3. it prints a lower limit than the Yes rests on.
// The subject and the words after the verb are read whole against closed lists. One unknown word there means the sentence is about something else (a
// deduction, a claim paper, a group of members), so it does not count. Titles and headings never count.

const ROOM_WORDS = String.raw`(?<!\bicu\s)(?<!intensive\s+care\s)\broom\s*(?:rent|charges?|tariff|boarding|eligibility|limit)`;
const ICU_WORDS = String.raw`\bicc?u\b|\bintensive\s+care(?:\s+unit)?\b`;
const AMBULANCE_WORDS = String.raw`(?<!\bair\s)\bambulance\b`;
const MATERNITY_WORDS = String.raw`\bmaternity\b|\bchild\s?-?births?\b|\bpregnan(?:cy|cies)\b|\bc-?\s?section\b|\bca?esarean\b|\bdeliver(?:y|ies)\b`;
const DAY_CARE_WORDS = String.raw`\bday\s*-?\s*care\b`;
const MENTAL_WORDS = String.raw`\bmental(?:ly)?\b|\bpsychiatr(?:ic|y)\b`;

// The benefits code can give a Yes or No on (fact-verdict.js). `query` finds the lines; `words` names the benefit; `limit`: a lower printed limit also counts.
// `weakNo`: a Nil or NA cell is a No. WHY not for room rent and ICU: "Room rent: NA" can mean that no limit applies.
const topic = (query, words, { limit = false, weakNo = true } = {}) => Object.freeze({ query, words: new RegExp(words, 'iu'), all: new RegExp(words, 'giu'), limit, weakNo });
const ROOM_TOPIC = topic('room rent charges', ROOM_WORDS, { limit: true, weakNo: false });
const ICU_TOPIC = topic('icu intensive care unit', ICU_WORDS, { limit: true, weakNo: false });
const OWN_LINE_TOPICS = Object.freeze({
  maternity_covered: topic('maternity childbirth pregnancy pregnant delivery caesarean', MATERNITY_WORDS),
  day_care_covered: topic('day care daycare', DAY_CARE_WORDS),
  mental_health_covered: topic('mental psychiatric', MENTAL_WORDS),
  room_rent_limit: ROOM_TOPIC, room_rent_text: ROOM_TOPIC,
  icu_limit: ICU_TOPIC, icu_limit_text: ICU_TOPIC,
  ambulance_limit: topic('ambulance', AMBULANCE_WORDS, { limit: true }),
});
/** The search words for the lines on one benefit, or null when code has no word list for it. */
export const ownLineQuery = factKey => OWN_LINE_TOPICS[factKey]?.query ?? null;

// Input bounds. WHY: the text comes from an uploaded PDF, so no pattern below may see text without a limit. Every pattern runs on one sentence of at most
// SENTENCE_MAX characters; a longer sentence is skipped, never cut, because a cut could drop the words that take a denial back.
export const OWN_TEXT_BOUNDS = Object.freeze({ clause: 4000, turn: 100_000, sentence: 400 });

// Words that may stand beside the benefit without changing what is spoken of.
const FILLER = new Set(('a an any the our your such of for to from by towards related relating arising traceable due medical surgical treatment treatments expense expenses cost costs charge charges bill bills claim claims '
  + 'benefit benefits cover coverage care procedure procedures surgery surgeries hospitalisation hospitalization inpatient in-patient disorder disorders illness illnesses disease diseases health behavioural behavioral '
  + 'normal incurred connected road emergency money please note').split(' '));
// WHY only for a grant: "All day care procedures are not covered" often means "not every one", and "the listed procedures" are a part of the benefit.
const GRANT_FILLER = new Set([...FILLER, 'all', 'listed']);
const CONDITION = /^\s*(?:under|in|for|at|on|with)\b|\b(?:if|when|where|while|unless|without|above|beyond|exceed\w*|excess|more|less|only|until|till|before|after|during|within|outside|abroad|overseas|except|excluding|other\s+than)\b/iu;
// "except ectopic pregnancy" and "unless due to an accident" are parts of the standard maternity exclusion that leave its denial of childbirth as it is.
const STANDARD_PARTS = /\bexcept\s+ectopic\s+pregnancy\b|\bunless\s+(?:it\s+is\s+)?due\s+to\s+(?:an\s+)?accident\b/giu;
const FINITE = /\d|\b(?:is|are|was|were|be|shall|will|not|no|covered|payable|paid|excluded|refer)\b/iu;

const pure = (item, found, filler) => found.words.test(item) && item.replace(found.all, ' ').split(' ').every(word => word === '' || filler.has(word.toLowerCase()));
const itemsOf = text => text.split(/[,/&]|\b(?:and|n?or|including|as\s+well\s+as)\b/iu).map(item => item.trim()).filter(Boolean);
// An ID number in running text ends a phrase ("Aadhaar 2345 6789 0123 maternity is not covered").
const phrase = text => text.replace(/\([^()]*\)/gu, ' ').replace(STANDARD_PARTS, ' ').replace(/\b(?:\d{4}[ -]?){1,5}\b/gu, ', ').replace(/ {2,}/gu, ' ');

/** The benefit is what the verb speaks about: the words before the verb, read back from it to the first item that is no plain noun phrase. */
function isSubject(before, found, filler) {
  const text = phrase(before.split(/[;:]/u).at(-1));
  if (CONDITION.test(text)) return false;
  for (const item of itemsOf(text).reverse()) {
    if (pure(item, found, filler)) return true;
    if (FINITE.test(item)) return false;
  }
  return false;
}
/** The benefit is what a "we do not pay for ..." speaks about: every word after the verb is a plain list that holds the benefit. */
function isObject(after, found, filler) {
  const text = phrase(after).replace(/^\s*(?:for|towards|in\s+respect\s+of)\b/iu, ' ').replace(/[.;!]+\s*$/u, '');
  const items = itemsOf(text);
  return !CONDITION.test(text) && !/[:;]/u.test(text) && !items.some(item => FINITE.test(item)) && items.some(item => pure(item, found, filler));
}

const AUX = String.raw`(?:is|are|was|were|be|been|shall|will|would|has|have|stands?)`;
const GRANTED = String.raw`(?:covered|payable|paid|available|admissible|allowed|reimbursed|reimbursable|provided|offered|claimable|opted)`;
const DENIED = new RegExp(String.raw`\b(?:${AUX}\s+){0,3}(?:not|never)\s+(?:be\s+|been\s+)?${GRANTED}\b|\b(?:isn|aren|won|wasn|weren)['’]t\s+(?:be\s+)?${GRANTED}\b|\b(?:${AUX}\s+){1,3}(?:(?:permanently|specifically|expressly|also)\s+)?(?:excluded|removed|withdrawn|deleted|discontinued|rejected|borne\s+by\s+(?:the\s+)?(?:insured|you|policyholder))\b|\b${AUX}\s+(?:an?\s+)?(?:(?:permanent|standard|general|specific|policy)\s+)?exclusions?\b`, 'iu');
const WE_DENY = /\b(?:we|you|company|insurer|policy|plan)\s+(?:(?:do|does|shall|will|would)\s+not|(?:do|does|wo)n['’]t|can\s?not)\s+(?:be\s+liable|cover|pay|reimburse|indemnify|provide|offer|have|get|claim)\b/iu;
const WE_GRANT = /^(?:we|the\s+company|the\s+insurer|this\s+policy|the\s+policy|your\s+policy|your\s+plan)\s+(?:(?:shall|will|also)\s+){0,2}(?:covers?|pays?|reimburses?|provides?|offers?)\b/iu;
const GRANTS = new RegExp(String.raw`\b(?:${AUX}\s+){1,3}(?:also\s+)?${GRANTED}\b`, 'iu');
const NOBODY = /^(?:you|claims?|expenses?|benefits?|no\s+(?:claims?|benefits?|payments?|amount|expenses?)|nothing)$/iu;
const BY_WHOM = /^\s*(?:(?:under|in|on|by|from)\s+(?:(?:this|the|your|our)\s+)?(?:policy|plan|cover|schedule|us|company|insurer|insured|policyholder|you)\b\s*)?/iu;
const OPTION_TAIL = /^(?:unless|until|except\s+(?:when|where|if))\b.*\b(?:opted|purchased|selected|chosen|availed|bought|taken|optional|rider|add-?\s?on)\b/iu;
const WAIT_TAIL = /^(?:during|within|for|until|till|before|in)\s+(?:the\s+)?(?:first|initial)\s+[\p{L}\d-]+(?:\s*\(\d+\))?\s+(?:days?|months?|years?)\b(?:\s+of\s+(?:the\s+)?(?:policy|cover|continuous\s+cover(?:age)?))?\s*[.!]*$/iu;
const OPTIONAL_GRANT = /\b(?:if|when|where|only|provided\s+that|subject\s+to|unless|once|not|optional|add-?\s?on|rider|opted|purchased|chosen|selected|schedule|table)\b/iu;

/** What the words after a denial do to it: 'plain', 'option' (an option adds the benefit back) or null (it holds only for some cases, or is about more). */
function tailOf(after, waitHeld) {
  const rest = after.split(';')[0].replace(BY_WHOM, '').trim();
  if (/^[.!]*$/u.test(rest)) return 'plain';
  if (OPTION_TAIL.test(rest)) return 'option';
  return WAIT_TAIL.test(rest) && !waitHeld ? 'plain' : null;
}

// The benefit's own label and its value cell. WHY the weak cells need a mark between label and value and a label of the cover: "Pregnancy: No" and "Mental
// illness: No" are answers on a proposal form, and "Maternity claims: Nil" is a claims history.
const STRONG_NO = String.raw`not\s+(?:covered|opted|available|payable|included|selected|taken)|excluded`;
const STRONG_YES = 'covered|included|opted|available|payable';
const CELL = new RegExp(String.raw`^(?<label>.{2,80}?)(?:\s*[:|–—]\s*|\s+-\s+|\s+)(?:(?<no>${STRONG_NO})|(?<yes>${STRONG_YES}))[\s.]*$`, 'iu');
const YES_NO_CELL = /^(?<label>.{2,80}?)(?:\s*[:|–—]\s*|\s+-\s+|\s+)(?:(?<no>no)|(?<yes>yes))[\s.]*$/iu;
const WEAK_CELL = /^(?<label>.{2,80}?)(?:\s*[:|–—]\s*|\s+-\s+)(?:nil|na|n\/a|n|not\s+applicable|(?:(?:rs\.?|inr|₹)\s*)?0(?:\s*\/-)?)[\s.]*$/iu;
const FORM_QUESTION = /\b(?:claims?|bills?|charges?|costs?)\b/iu;
const COVER_LABEL = /\b(?:maternity|day\s*-?\s*care|ambulance|cover(?:age)?|benefits?|treatments?|expenses?)\b/iu;
function cellOf(row, found) {
  const labelled = hit => hit && pure(hit.groups.label.replace(/\bsum\s+insured\b/iu, ' '), found, FILLER);
  const strong = CELL.exec(row);
  if (labelled(strong)) return strong.groups.no ? 'no' : 'yes';
  if (!found.weakNo) return null;
  const said = YES_NO_CELL.exec(row);
  if (labelled(said) && !FORM_QUESTION.test(said.groups.label) && COVER_LABEL.test(said.groups.label)) return said.groups.no ? 'no' : 'yes';
  const weak = WEAK_CELL.exec(row);
  return labelled(weak) && !FORM_QUESTION.test(weak.groups.label) ? 'no' : null;
}

const DEFINITION = /\bmeans?\b|\b(?:is|are)\s+defined\s+as\b|\brefers?\s+to\b|\?$/iu;

/** What one sentence says about the benefit: { denies, grants, option }. */
function readSentence(raw, found, waitHeld) {
  const none = { denies: false, grants: false, option: false };
  if (!found.words.test(raw) || DEFINITION.test(raw)) return none;
  const sentence = raw.replace(LIST_MARK, '');
  const cells = sentence.split('|').map(cell => cell.trim()).filter(Boolean);
  if (cells.length > 1) {
    // A weak cell counts only in a two-cell row: in a longer row it can belong to another column.
    const topicOfRow = cells.length > 2 ? { ...found, weakNo: false } : found;
    const read = cells.slice(0, -1).map((cell, index) => cellOf(`${cell} | ${cells[index + 1]}`, topicOfRow));
    return { ...none, denies: read.includes('no'), grants: read.includes('yes') };
  }
  const cell = cellOf(sentence, found);
  if (cell) return { ...none, denies: cell === 'no', grants: cell === 'yes' };

  const denied = DENIED.exec(sentence);
  if (denied) {
    const before = sentence.slice(0, denied.index);
    const after = sentence.slice(denied.index + denied[0].length);
    // "Claims are not payable for childbirth", "You are not covered for maternity".
    if (NOBODY.test(before.trim()) && /^\s*for\b/iu.test(after)) return objectDenial(after, found, none);
    const tail = isSubject(before, found, FILLER) ? tailOf(after, waitHeld) : null;
    return tail ? { ...none, denies: true, option: tail === 'option' } : none;
  }
  const refused = WE_DENY.exec(sentence);
  if (refused) return CONDITION.test(sentence.slice(0, refused.index)) ? none : objectDenial(sentence.slice(refused.index + refused[0].length), found, none);
  const granted = GRANTS.exec(sentence);
  if (granted) {
    const before = sentence.slice(0, granted.index).trim();
    const after = sentence.slice(granted.index + granted[0].length);
    // "Nothing is payable for maternity", "No claim shall be payable for maternity", "Neither maternity nor infertility is covered".
    if (/^(?:no|nothing)\b/iu.test(before)) return NOBODY.test(before) && /^\s*for\b/iu.test(after) ? objectDenial(after, found, none) : none;
    const neither = /^neither\s+/iu.exec(before);
    if (neither) return isSubject(before.slice(neither[0].length), found, FILLER) && tailOf(after, waitHeld) === 'plain' ? { ...none, denies: true } : none;
    if (OPTIONAL_GRANT.test(sentence)) return none;
    const grants = isSubject(before, found, GRANT_FILLER) || (NOBODY.test(before) || /^(?:we|you)$/iu.test(before)) && isObject(after, found, GRANT_FILLER);
    return { ...none, grants };
  }
  const gives = WE_GRANT.exec(sentence);
  if (gives && !OPTIONAL_GRANT.test(sentence)) return { ...none, grants: isObject(sentence.slice(gives[0].length).split(/\bup\s?to\b/iu)[0], found, GRANT_FILLER) };
  return none;
}
function objectDenial(after, found, none) {
  const option = /\b(?:unless|until|except\s+(?:when|where|if))\b.*$/iu.exec(after);
  const added = option !== null && OPTION_TAIL.test(option[0]);
  const text = (added ? after.slice(0, option.index) : after).replace(/\s(?:under|in|on)\s+(?:(?:this|the|your|our)\s+)?(?:policy|plan)\b\s*(?=[.!]*\s*$)/iu, '');
  return isObject(text, found, FILLER) ? { ...none, denies: true, option: added } : none;
}

// Sentences of one clause. A line break is a space inside running text, and an end after a full stop, a label row, a heading colon or before a list mark.
const LIST_MARK = /^\s*(?:[•▪*–-]\s|\(?(?:\d{1,2}|[a-z]|[ivx]{1,4})[.)]\s)/iu;
function sentencesOf(text) {
  const { clause, sentence: max } = OWN_TEXT_BOUNDS;
  // WHY two cuts: NFKC can make a text longer.
  const lines = text.slice(0, clause).normalize('NFKC').slice(0, clause).replace(/\p{Cf}/gu, '').split(/[\r\n]\s*/u).map(line => line.replace(/\s+/gu, ' ').trim()).filter(Boolean);
  const joined = [];
  // The end of the text joined so far. WHY only the end: a test over the whole of it on every line would grow with the square of the text.
  let end = null;
  for (const line of lines) {
    const short = end !== null && end.length <= 80;
    // A short line before a new capital is a heading or a list item of its own, unless the new line opens with the verb of the same sentence.
    const item = short && /^\p{Lu}/u.test(line) && !/^(?:is|are|shall|will|not|be|and|or)\b/iu.test(line) && end.split(' ').length <= 5;
    // A line that opens with the verb continues the sentence above it, even after a colon ("note: maternity\nis not covered.").
    const runsOn = end !== null && /^(?:is|are|shall|will|not|be)\b/u.test(line) && !/[.?!;]$/u.test(end);
    if (end === null || !runsOn && (item || /[.?!:;]$/u.test(end) || /[:|]/u.test(line) || /[|]|:\s?\S+(?:\s\S+){0,3}$/u.test(end) || LIST_MARK.test(line))) {
      joined.push([line]);
      end = line.slice(-120);
    } else {
      joined.at(-1).push(line);
      end = `${end} ${line.slice(-120)}`.slice(-120);
    }
  }
  // "Rs. 5,000", "No. 4" and "Excl. 18" hold a full stop that ends nothing.
  const sentences = joined.flatMap(parts => parts.join(' ').split(/(?<=[.?!])(?<!\b(?:rs|no|nos|excl|sec|approx|e\.g|i\.e)\.) (?=[\p{L}(])/iu));
  // The last sentence of a cut text is not whole.
  if (text.length > clause) sentences.pop();
  return sentences.map(line => line.trim()).filter(line => line !== '' && line.length <= max);
}

// Every amount of money (paise) and share of the sum insured a stretch prints. "Bills above Rs 2,000 need a doctor's note" prints a threshold, not a limit.
const amountsIn = text => [...text.matchAll(/(?:\brs\.?|\binr|₹)\s*(\d[\d,]{0,14}(?:\.\d{1,4})?)\s*(lakhs?|lacs?)?|\b(\d[\d,]{0,14})\s*(?:\/-|(?=per\s+(?:day|hospitali|event|trip|claim)))/giu)]
  .filter(hit => !/\b(?:above|over|more\s+than|in\s+excess\s+of)\s*$/iu.test(text.slice(Math.max(0, hit.index - 30), hit.index)))
  .map(hit => Math.round(Number((hit[1] ?? hit[3]).replace(/,/g, '')) * (hit[2] ? 100_000 : 1) * 100)).filter(amount => amount > 0);
const sharesIn = text => [...text.matchAll(/(\d{1,3}(?:\.\d{1,4})?)\s*(?:%|per\s?cent\b)(?!\s*(?:co-?\s?pay|deduct))/giu)].map(hit => Number(hit[1])).filter(share => share > 0 && share < 100);
const NO_CAP_VALUE = /\bactuals?\b|\b(?:no|without\s+any|without)\s+(?:limit|cap|capping|sub-?\s?limit)\b/iu;
const ANY_LIMIT_LABEL = new RegExp([ROOM_WORDS, ICU_WORDS, String.raw`\bambulance\b`, String.raw`\b(?:co-?\s?pay\w{0,10}|deductible|bonus|premium|gst|(?:hospital|daily)\s+cash|health\s+check)`].join('|'), 'giu');
const NOT_A_LIMIT = /\b(?:not(?!\s+(?:exceed\w*|more\s+than))|never|excluded|excess|minimum|attendants?|companions?|visitors?|dead\s+body|mortal\s+remains)\b/iu;

/** A lower limit on the same benefit than the Yes rests on. askedMinor null: the Yes rests on a printed no-cap text, so any limit is lower. */
function lowerLimit(sentence, { words }, { askedMinor, sumInsuredMinor }) {
  if (DEFINITION.test(sentence) || NOT_A_LIMIT.test(sentence)) return false;
  const labels = [...sentence.matchAll(ANY_LIMIT_LABEL)];
  return labels.some((label, index) => {
    if (!words.test(sentence.slice(Math.max(0, label.index - 16), label.index + label[0].length)) || !words.test(sentence.slice(label.index))) return false;
    // The value may follow a joined label ("Room rent and ICU: Rs 2,000 per day"), so an empty stretch runs on to the next one.
    let stretch = '';
    for (let next = index; next < labels.length; next += 1) {
      stretch = sentence.slice(label.index, labels[next + 1]?.index ?? sentence.length);
      if (/\d/.test(stretch) || NO_CAP_VALUE.test(stretch)) break;
    }
    // The printed sum insured is not a limit on this benefit, and a new "Label:" after a value opens another row.
    stretch = stretch.replace(/\bsum\s+insured\s*(?:of|is|:|-)?\s*(?:rs\.?|inr|₹)\s*\d[\d,]{0,14}/giu, 'sum insured');
    const digit = stretch.search(/\d/u);
    const row = digit < 0 ? null : / \p{Lu}[\p{L}-]{0,30}(?: [\p{L}-]{1,30}){0,4} ?:/u.exec(stretch.slice(digit));
    if (row) stretch = stretch.slice(0, digit + row.index);
    // "At actuals" is the value; an amount after it counts only when a limit word brings it in ("at actuals, maximum Rs 5,000 per day").
    const noCap = NO_CAP_VALUE.exec(stretch);
    if (noCap && !/\b(?:max\w{0,5}|up\s?to|subject\s+to|limited|restricted|capped)\b/iu.test(stretch.slice(noCap.index + noCap[0].length))) return false;
    const amounts = amountsIn(stretch);
    const shares = sharesIn(stretch);
    if (labels.length === 1 && amounts.length === 0 && shares.length === 0) {
      // "We pay up to Rs 2,000 for road ambulance" prints the limit before the benefit.
      const before = sentence.slice(0, label.index);
      if (/\b(?:up\s?to|max\w{0,5}|limited|restricted|capped|per\s+day|of\s+(?:the\s+)?(?:sum\s+insured|si))\b/iu.test(before)) { amounts.push(...amountsIn(before)); shares.push(...sharesIn(before)); }
    }
    if (askedMinor === null) return amounts.length > 0 || shares.length > 0;
    // A share with its own printed amount beside it is settled by the amount; a share alone needs the sum insured, and with none it may be lower.
    if (amounts.length > 0) return amounts.some(amount => amount < askedMinor);
    return shares.some(share => !Number.isInteger(sumInsuredMinor) || (sumInsuredMinor * share) / 100 < askedMinor);
  });
}

const LINE_MAX = 150;
const DENIED_AT = /\b(?:not|no|nothing|neither|cannot|nil|na|excluded|exclusions?|removed|withdrawn|deleted|rejected|borne)\b/giu;
const GRANTED_AT = new RegExp(String.raw`\b(?:${GRANTED}|cover|pay|yes)\b`, 'giu');
const LIMIT_AT = /(?:\brs\.?|\binr|₹)?\s*\d[\d,]{0,14}/giu;
// What the answer shows of a sentence. A long one is shown as two cuts, the benefit words and the words that disagree, so the person always sees both.
function shownLine(sentence, words, disagreeing) {
  const text = sentence.replaceAll('"', "'");
  if (text.length <= LINE_MAX) return text;
  const at = words.exec(text).index;
  const places = [...text.matchAll(disagreeing)].map(hit => hit.index);
  const spot = places.find(place => place >= at) ?? places.at(-1) ?? at;
  const wordStart = index => (index <= 0 ? 0 : text.lastIndexOf(' ', index) + 1);
  const cut = (from, size) => { const piece = text.slice(from, from + size); return (from + size >= text.length ? piece : piece.slice(0, piece.lastIndexOf(' '))).trim(); };
  const [first, second] = at <= spot ? [at, spot] : [spot, at];
  if (second - first < LINE_MAX - 50) return cut(wordStart(first), LINE_MAX);
  return `${cut(wordStart(first), 80)} … ${cut(wordStart(second), 60)}`;
}

// The standard exclusion code ("Code-Excl18"). FOR LEGAL REVIEW. WHY such a line is no denial here: every policy of this kind prints it as general wording,
// also a policy whose schedule says that the cover was bought, so it does not override the schedule cell.
const STANDARD_EXCLUSION = /\bexcl(?:usion)?\s?[-–.]?\s?(?:no\.?\s?)?\d{1,2}\b/iu;
const WAIVED = /\bexclusions?\b.{0,80}\b(?:not\s+(?:be\s+)?appl(?:y|ies|icable)|waived|deleted|removed)\b/iu;
const squash = text => String(text ?? '').slice(0, OWN_TEXT_BOUNDS.sentence).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * The first line of the person's own document that disagrees with the code verdict, or null.
 * clauses: [{ text, page }] from the person's own documents only (the caller drops linked insurer wording), best search hit first.
 * factLine: { quote, page } of the line the verdict was read from; it is never compared with itself.
 * waitHeld: the verdict has already read a waiting period for this benefit, so an exclusion that only lasts for the wait is not news.
 */
export function ownDisagreeingLine({ factKey, verdict, clauses, factLine = null, waitHeld = false, askedMinor = null, sumInsuredMinor = null }) {
  const found = OWN_LINE_TOPICS[factKey];
  if (!found || !Array.isArray(clauses)) return null;
  const quote = squash(factLine?.quote);
  let left = OWN_TEXT_BOUNDS.turn;
  for (const clause of clauses) {
    if (left <= 0) return null;
    if (!Number.isInteger(clause?.page) || clause.page < 1 || typeof clause.text !== 'string') continue;
    left -= Math.min(clause.text.length, OWN_TEXT_BOUNDS.clause);
    const sentences = sentencesOf(clause.text);
    // "Maternity is excluded. This exclusion does not apply since maternity cover is in force."
    if (sentences.some(sentence => WAIVED.test(sentence))) continue;
    for (const sentence of sentences) {
      if (!found.words.test(sentence) || STANDARD_EXCLUSION.test(sentence)) continue;
      if (quote !== '' && clause.page === factLine.page && (squash(sentence).includes(quote) || quote.includes(squash(sentence)))) continue;
      const said = readSentence(sentence, found, waitHeld);
      const lower = verdict === 'covered' && !said.denies && found.limit && lowerLimit(sentence, found, { askedMinor, sumInsuredMinor });
      if (!(verdict === 'covered' ? said.denies || lower : said.grants || said.option)) continue;
      return Object.freeze({ clause, sentence, line: shownLine(sentence, found.words, lower ? LIMIT_AT : verdict === 'covered' ? DENIED_AT : GRANTED_AT), page: clause.page });
    }
  }
  return null;
}
