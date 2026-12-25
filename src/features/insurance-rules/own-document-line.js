// #844 D5: does a line of the person's own document say the opposite of the code Yes or No? Pure and closed: fixed word lists, no model, no database.
// Why it exists: the schedule printed "Maternity cover: Covered" while the same person's document printed "Maternity expenses are not covered.", and code
// said Yes. Code does not pick between two readings of the person's own papers: the verdict becomes Depends and both lines are shown.
//
// What counts: a line on the same benefit that excludes it (against a Yes), grants it (against a No), excludes it and adds it back on an option (against
// either), or prints a lower limit than the Yes rests on. What changes nothing: a line that agrees, defines the term, covers another benefit or only a part of this
// one ("infertility", "pre-natal", "outpatient"), or only sets a condition (a claim paper, a place, a limit on use, a wait the verdict has already read).
//
// The reader walks the predicates of one sentence in print order. "X is not covered" speaks about the words before it; "We do not cover X" and
// "Not covered: X" speak about the words after it. So in "Maternity is covered and infertility is not covered" each verb keeps its own subject.

const PART_WORDS = String.raw`out-?\s?patients?|opd|infertil\w*|sub-?fertil\w*|ivf|assisted\s+reproduct\w*|surroga\w*|sterili[sz]\w*|contracept\w*|new-?\s?borns?|bab(?:y|ies)|vaccin\w*|pre-?\s?natal|post-?\s?natal|ante-?\s?natal|counsel\w*|rehabilitat\w*|consult\w*|pharmacy|diagnostics?|dental|cosmetic|miscarriage|abortion|termination|ectopic|complications?\s+(?:of|arising|due|from)|cash|pre-?\s?hospitali[sz]ation|post-?\s?hospitali[sz]ation|bonus|domiciliary|donors?|equipment|alcohol\w*|substance|addict\w*|drugs?|suicid\w*|self-?\s?(?:harm|inflicted)|attendants?|deposit|air|kits?|tests?`;
const ROOM_WORDS = String.raw`(?<!\bicu\s)(?<!intensive\s+care\s)\broom\s*(?:rent|charges?|tariff|boarding|eligibility|limit)`;
const ICU_WORDS = String.raw`\bicc?u\b|\bintensive\s+care\b`;
const AMBULANCE_WORDS = String.raw`(?<!\bair\s)\bambulance\b`;
// "Delivery of medicines at home" is not childbirth; "day care centre" names a place, not the benefit.
const MATERNITY_WORDS = String.raw`\bmaternity\b|\bchild\s?-?births?\b|\bpregnan\w*|\bc-?\s?section\b|\bca?esarean\b|(?<!\b(?:home|drug|medicine)\s)\bdeliver(?:y|ies)\b(?!\s+of\s+(?!(?:a\s+|the\s+)?(?:child|baby)))`;
const DAY_CARE_WORDS = String.raw`\bday\s*-?\s*care\b(?!\s+(?:cent(?:re|er)|unit|facilit|hospital))`;
const MENTAL_WORDS = String.raw`\bmental(?:ly)?\b|\bpsychiatr(?:ic|y)\b`;

// A phrase about the limit, the wait or the transfer of a benefit is not a phrase about the benefit ("the maternity limit is not included in the sum insured").
const ABOUT_THE_BENEFIT = String.raw`\bambulance\b|\b(?:sub-?\s?)?limits?\b|\bco-?\s?pay\w*|\bdeductibles?\b|\bcashless\b|\bwaiting\s+periods?\b|\bportability\b`;

// The benefits code can give a Yes or No on (fact-verdict.js). `query` finds the lines; `words` names the benefit; `other` is a different benefit of this list.
const topic = (query, words, others, limit = false) => Object.freeze({ query, words: new RegExp(words, 'iu'), other: new RegExp([`\\b(?:${PART_WORDS})\\b`, ...others].join('|'), 'iu'), limit });
const ROOM_TOPIC = topic('room rent charges', ROOM_WORDS, [ICU_WORDS, AMBULANCE_WORDS], true);
const ICU_TOPIC = topic('icu intensive care unit', ICU_WORDS, [AMBULANCE_WORDS], true);
const OWN_LINE_TOPICS = Object.freeze({
  maternity_covered: topic('maternity childbirth pregnancy pregnant delivery caesarean', MATERNITY_WORDS, [DAY_CARE_WORDS, MENTAL_WORDS, ROOM_WORDS, ABOUT_THE_BENEFIT]),
  day_care_covered: topic('day care daycare', DAY_CARE_WORDS, [MATERNITY_WORDS, MENTAL_WORDS, ROOM_WORDS, ABOUT_THE_BENEFIT]),
  mental_health_covered: topic('mental psychiatric', MENTAL_WORDS, [MATERNITY_WORDS, DAY_CARE_WORDS, ROOM_WORDS, ABOUT_THE_BENEFIT]),
  room_rent_limit: ROOM_TOPIC, room_rent_text: ROOM_TOPIC,
  icu_limit: ICU_TOPIC, icu_limit_text: ICU_TOPIC,
  ambulance_limit: topic('ambulance', AMBULANCE_WORDS, [ROOM_WORDS, ICU_WORDS], true),
});
/** The search words for the lines on one benefit, or null when code has no word list for it. */
export const ownLineQuery = factKey => OWN_LINE_TOPICS[factKey]?.query ?? null;

const GRANTED = String.raw`(?:covered|payable|paid|available|admissible|included|allowed|permitted|provided|reimbursed|reimbursable|applicable|offered|eligible|claimable|indemnified|opted)`;
const PAY_VERB = String.raw`(?:cover|pay|reimburse|indemnify|include|provide|extend|admit|offer)`;
const PREDICATE = new RegExp([
  // Denials that speak about the words before them.
  String.raw`(?<denied>(?:\b(?:is|are|was|were|be|shall|will|would|does|do|stands?|has|have|been)\s+){0,3}\b(?:not|never)\s+(?:be\s+|been\s+|a\s+)?(?:\w+ly\s+)?(?:${GRANTED}|covered\s+benefit|(?:a\s+)?part\s+of)\b|\b(?:\p{L}+n['’]t|isnt|arent|wont)\s+(?:be\s+)?${GRANTED}\b|\b(?:(?:is|are|be|been|has|have|shall|will)\s+)*(?:removed|withdrawn|deleted|discontinued|rejected|repudiated|declined|borne\s+by\s+(?:the\s+)?(?:insured|you|customer|policyholder))\b|\bcan\s?not\s+be\s+(?:${GRANTED}|claimed)\b|\bexcluded\b|\b(?:is|are|as|being)\s+(?:an?\s+)?(?:(?:permanent|standard|general|specific|policy)\s+)*exclusions?\b|\bout(?:side)?\s+(?:of\s+)?(?:the\s+)?scope\b)`,
  // Denials that speak about the words after them.
  String.raw`(?<denies>\b(?:do|does|shall|will|would)\s+not\s+(?:be\s+(?:liable|responsible)|make\s+any\s+payment|have|carry|contain|get|receive|${PAY_VERB})\b|\b(?:don|doesn|won|shan)['’]?t\s+${PAY_VERB}\b|\bexcludes\b|\bcan\s?not\s+(?:claim|avail|get)\b|\bno\s+(?:cover(?:age)?|benefits?|payments?|claims?(?!\s+(?:limit|bonus|free|history|form|document))|expenses?|amount|liability)\b|\bnothing\s+(?:is|shall\s+be|will\s+be)\s+payable\b|\bwithout\s+cover\b|\bexclusions?\s*[:–-]|\bno\b(?!\s+(?:waiting|limit|cap|sub|co-?\s?pay|deduct|claim|separate|additional|extra|age|need)))`,
  String.raw`(?<grants>\b(?:we|company|insurer|policy|plan)\s+(?:(?:shall|will|also|does|hereby)\s+)*${PAY_VERB}s?\b|\b(?:shall|will)\s+(?:also\s+)?${PAY_VERB}\b|\b(?:covers|includes)\b)`,
  String.raw`(?<granted>(?:\b(?:is|are|shall|will|be|also|hereby|been|has|have)\s+){0,4}\b${GRANTED}\b)`,
].join('|'), 'giu');

const DEFINITION = /\bmeans?\b|\bshall\s+mean\b|\b(?:is|are)\s+defined\s+as\b|\brefers?\s+to\b/iu;
// Words that place the benefit as the setting of another item ("pre-natal tests under the maternity benefit").
const SETTING = /\b(?:under|within|as\s+part\s+of|other\s+than|except(?:\s+for)?|excluding|apart\s+from|in\s+addition\s+to|besides|over\s+and\s+above|in\s+excess\s+of|exceeding|above|beyond|during|after|before|unless|if|when|where|subject\s+to|as(?!\s+well))\b[^,;]*/giu;
const OPTION_WORDS = String.raw`(?:opt(?:ed|s|ing)?|optional|purchased?|select(?:ed)?|chosen|chooses?|availed|bought|taken|add-?\s?on|rider|shown|specified|mentioned|stated|in\s+force|schedule)`;
const ADDS_BACK = new RegExp(String.raw`\b(?:unless|except\s+(?:when|where|if)|until|only\s+if|if)\b.*\b${OPTION_WORDS}\b`, 'iu');
const ON_OPTION = new RegExp(String.raw`\b(?:if|when|where|only|provided|subject\s+to|as|unless|once)\b.*\b${OPTION_WORDS}\b|\b(?:optional|add-?\s?on|rider)\b`, 'iu');
const WAIVED = /\bexclusions?\b.{0,80}\b(?:not\s+(?:be\s+)?appl\w*|waived|deleted|removed)\b|\bnot\s+excluded\b/iu;
const WAIT_TAIL = /^[\s,]*(?:during|within|for|until|till|before|in|prior\s+to)\s+(?:the\s+)?(?:first|initial|waiting|completion|expiry|\d+)/iu;
const CONDITION_TAIL = /^[\s,]*(?:beyond|in\s+excess|exceeding|more\s+than|above|if|when|where|in\s+case|outside|abroad|overseas|at\s+(?:home|(?:any\s+)?(?:non|un\w+|clinics?|blacklisted|delisted|excluded))|in\s+(?:cash|advance)\b|(?:until|till|before)\b(?!.*(?:\d|first|initial|waiting|months?|years?|days?))|in\s+(?:any\s+|a\s+)?(?:non|un\w+|clinics?|opd|out)|for\s+(?:the\s+)?(?:same|second|third|subsequent|more\s+than|(?:un)?married|dependent\w*|daughters?|sons?|child(?:ren)?|parents?|siblings?|minors?|attendants?|companions?|visitors?))/iu;
// The words before the verb narrow what is denied ("claims without bills", "expenses above Rs 50,000", "If the stay is short, day care").
const SUBJECT_CONDITION = /\b(?:without|if|when|where|in\s+case|above|beyond|exceeding|in\s+excess\s+of|more\s+than)\b/iu;
const PERSON_PART = /\bfor\s+(?:the\s+|any\s+)?(?:unmarried|dependent\w*|daughters?|sons?|child(?:ren)?|parents?|siblings?|minors?)\b/iu;
const EXCLUSION_CODE = /\bexcl\w*\s*[-–.]?\s*(?:no\.?\s*)?\d{1,2}\b/iu;
const EXCLUSION_HEADING = /\b(?:exclusions?|not\s+(?:covered|payable)|do(?:es)?\s+not\s+cover|not\s+(?:be\s+liable|pay)\b.*)\b/iu;

// Sentences of one clause. A line break is a space inside running text, and an end after a full stop, a label row, a heading colon or before a list mark.
const LIST_MARK = /^\s*(?:[•▪*–-]\s|\(?(?:\d{1,2}|[a-z]|[ivx]{1,4})[.)]\s)/iu;
function sentencesOf(text) {
  const lines = String(text ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').split(/\r?\n/).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const joined = [];
  for (const line of lines) {
    const before = joined.at(-1);
    // A short line before a new capital is a heading or a list item of its own, unless the new line opens with the verb of the same sentence.
    const item = before !== undefined && before.split(' ').length <= 5 && /^\p{Lu}/u.test(line) && !/^(?:is|are|shall|will|not|be|and|or)\b/iu.test(line);
    // A line that opens with the verb continues the sentence above it, even after a colon ("note: maternity\nis not covered.").
    const runsOn = before !== undefined && !/[.?!;]$/.test(before) && /^(?:is|are|shall|will|not|be)\b/u.test(line);
    const ends = before === undefined || !runsOn && (item || /[.?!:;]$/.test(before) || /[:|]/.test(line) || /[|]|:\s*\S+(?:\s+\S+){0,3}$/.test(before) || LIST_MARK.test(line));
    if (ends) joined.push(line); else joined[joined.length - 1] = `${before} ${line}`;
  }
  // "Rs. 5,000", "No. 4" and "Excl. 18" hold a full stop that ends nothing.
  return joined.flatMap(line => line.split(/(?<=[.?!])(?<!\b(?:rs|no|nos|excl|sec|approx|e\.g|i\.e)\.)\s+(?=[\p{Lu}(])/iu)).map(line => line.trim()).filter(Boolean);
}

// The words name the benefit itself, not another benefit and not only a part of it. A list is read item by item.
function namesBenefit(text, { words, other }) {
  return text.replace(SETTING, ' ').split(/[,/&();:|]|\b(?:and|n?or|neither|as\s+well\s+as|including|along\s+with)\b/iu).some(item => words.test(item) && !other.test(item) && !PERSON_PART.test(item));
}

// Fail safe for spellings of a denial that no predicate above reads: a sentence that names only this benefit, holds a denial word and sets no condition.
// WHY the paper words: "bills need not be sent for maternity" is about a claim paper.
const DENIAL_WORD = /\b(?:not|no|never|neither|nor|cannot|excluded|exclusions?|\p{L}+n['’]t)\b/iu;
const PAPER_WORDS = /\b(?:submit\w*|documents?|bills?|papers?|forms?|notif\w*|intimat\w*|inform\w*|approval|pre-?\s?auth\w*|network|premium|proposal|age|years?|months?|days?|hours?)\b/iu;
const looseDenial = (text, found) => DENIAL_WORD.test(text) && !found.other.test(text) && !PAPER_WORDS.test(text) && !SUBJECT_CONDITION.test(text) && namesBenefit(text, found);

/** What one sentence says about the benefit: { denies, grants, addsBack }. */
function readSentence(sentence, found, { waitHeld, heading }) {
  const said = { denies: false, grants: false };
  if (!found.words.test(sentence) || DEFINITION.test(sentence) || /\?$/.test(sentence)) return said;
  if (WAIVED.test(sentence)) return { ...said, grants: true };
  const text = sentence.replace(/\bnot\s+only\b/giu, ' ').replace(/\bnot\s+limited\s+to\b/giu, ' ');
  // A table row: the value cell belongs to the label cell before it.
  const cells = text.split('|').map(cell => cell.trim()).filter(Boolean);
  if (cells.length > 1) {
    cells.forEach((cell, index) => {
      if (!found.words.test(cell)) return;
      const next = cells[index + 1] ?? '';
      const value = /^(?:yes|no|nil|na|n\/a)\.?$/iu.test(next) ? ({ yes: 'covered', no: 'not covered' })[next.toLowerCase().replace('.', '')] ?? '' : next;
      const read = readSentence(`${cell}: ${value}`, found, { waitHeld, heading: false });
      said.denies ||= read.denies; said.grants ||= read.grants;
    });
    return said;
  }
  const label = /^([^:]+):\s*(yes|no)\.?$/iu.exec(text) ?? /^((?:[^\s:]+\s+){1,4})(yes|no)\.?$/iu.exec(text);
  if (label) return namesBenefit(label[1], found) ? { denies: label[2].toLowerCase() === 'no', grants: label[2].toLowerCase() === 'yes' } : said;
  const hits = [...text.matchAll(PREDICATE)];
  if (hits.length === 0) {
    const listed = (heading || EXCLUSION_CODE.test(text)) && namesBenefit(text, found);
    return listed ? { ...said, denies: true } : said;
  }
  const kindOf = hit => Object.keys(hit.groups).find(name => hit.groups[name] !== undefined);
  // "We cover all illnesses except maternity" denies maternity; "Nothing is payable except maternity" grants it.
  const but = /\b(?:except(?:\s+for)?|excluding|other\s+than|apart\s+from|but\s+not)\s+(?=\S)/iu.exec(text);
  const last = but ? hits.filter(hit => hit.index < but.index).at(-1) : undefined;
  if (last && !found.words.test(text.slice(0, but.index)) && namesBenefit(text.slice(but.index + but[0].length), found)) {
    return kindOf(last) === 'denied' || kindOf(last) === 'denies' ? { ...said, grants: true } : { ...said, denies: true };
  }
  let from = 0;
  let taken = -1;
  let settled = false;
  hits.forEach((hit, index) => {
    if (index === taken) return;
    // A semicolon ends the subject: "road ambulance up to Rs 4,000; air ambulance not covered".
    const before = text.slice(from, hit.index).split(';').at(-1);
    from = hit.index + hit[0].length;
    let after = text.slice(from, hits[index + 1]?.index ?? text.length);
    const kind = kindOf(hit);
    // "No claim shall be payable for maternity": the "no" denies the verb that follows it in the same phrase, so both are one denial.
    if (kind === 'denies' && /^no/iu.test(hit[0]) && hits[index + 1] && kindOf(hits[index + 1]) === 'granted' && !/[,;]|\b(?:and|but)\b/iu.test(after)) {
      taken = index + 1;
      const verb = hits[taken];
      after += ` ${text.slice(verb.index + verb[0].length, hits[taken + 1]?.index ?? text.length)}`;
      from = verb.index + verb[0].length;
    }
    // "Not covered: maternity, infertility" and "Claims are not payable for childbirth" speak about the words after them.
    const generic = !found.words.test(before) && !found.other.test(before) && /^[\s:]|^$/u.test(after) && (/^\s*[:–-]/u.test(after) || /\b(?:claims?|benefits?|expenses?|amounts?|cover(?:age)?|following|nothing|company|we|you|insured(?:\s+persons?)?)\b/iu.test(before) && /^\s*(?:for|towards|in\s+respect\s+of)\b/iu.test(after));
    const forward = kind === 'denies' || kind === 'grants' || generic;
    if (!namesBenefit(forward ? after : before, found)) return;
    settled = true;
    if (kind === 'granted' && /\bneither\b/iu.test(before)) { said.denies = true; return; }
    if (kind === 'granted' || kind === 'grants') { said.grants = true; return; }
    const tail = forward ? after.replace(/^.*?(?=\b(?:beyond|if|when|where|during|within|until|till|before|outside|abroad|exceeding|unless)\b)/iu, '') : text.slice(from);
    if (!ADDS_BACK.test(text)) {
      if (waitHeld && (WAIT_TAIL.test(tail) || /\bwaiting\s+period\b/iu.test(text))) return;
      if (CONDITION_TAIL.test(tail) || SUBJECT_CONDITION.test(before)) return;
    }
    said.denies = true;
  });
  if (!settled && looseDenial(text, found)) said.denies = true;
  return said;
}

// Every amount of money (paise) and share of the sum insured a stretch prints.
const amountsIn = text => [...text.matchAll(/(?:\brs\.?|\binr|₹)\s*(\d[\d,]*(?:\.\d+)?)\s*(lakhs?|lacs?)?|\b(\d[\d,]*)\s*(?:\/-|(?=per\s+(?:day|hospitali|event|trip|claim)))/giu)]
  // "Bills above Rs 2,000 need a doctor's note" prints a threshold; it is a limit only when the sentence also denies something.
  .filter(hit => !/\b(?:above|over|exceeding|more\s+than|in\s+excess\s+of)\s*$/iu.test(text.slice(0, hit.index)) || /\b(?:not|borne|excluded)\b/iu.test(text))
  .map(hit => Math.round(Number((hit[1] ?? hit[3]).replace(/,/g, '')) * (hit[2] ? 100_000 : 1) * 100)).filter(amount => amount > 0);
const sharesIn = text => [...text.matchAll(/(\d{1,3}(?:\.\d+)?)\s*(?:%|per\s?cent\b)(?!\s*(?:co-?\s?pay|deduct))/giu)].map(hit => Number(hit[1])).filter(share => share > 0 && share < 100);
const NO_CAP_VALUE = /\bactuals?\b|\b(?:no|without\s+any|without)\s+(?:limit|cap|capping|sub-?\s?limit)\b/iu;
const ANY_LIMIT_LABEL = new RegExp([ROOM_WORDS, ICU_WORDS, String.raw`\bambulance\b`, String.raw`\b(?:co-?\s?pay\w*|deductible|bonus|premium|gst|(?:hospital|daily)\s+cash|health\s+check)`].join('|'), 'giu');

/** A lower limit on the same benefit than the Yes rests on. askedMinor null: the Yes rests on a printed no-cap text, so any limit is lower. */
function lowerLimit(sentence, { words }, { askedMinor, sumInsuredMinor }) {
  if (DEFINITION.test(sentence)) return false;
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
    stretch = stretch.replace(/\bnot\s+limited\s+to\b/giu, ' ').replace(/\bsum\s+insured\s*(?:of|is|:|-)?\s*(?:rs\.?|inr|₹)\s*\d[\d,]*(?:\.\d+)?/giu, 'sum insured').replace(/(\d.*?)\s\p{Lu}[\p{L}-]*(?:\s[\p{L}-]+){0,4}\s*:.*$/u, '$1');
    // "At actuals" is the value; an amount after it counts only when a limit word brings it in ("at actuals, maximum Rs 5,000 per day").
    const noCap = NO_CAP_VALUE.exec(stretch);
    if (noCap && !/\b(?:max\w*|up\s?to|subject\s+to|limited|restricted|capped)\b/iu.test(stretch.slice(noCap.index + noCap[0].length))) return false;
    const amounts = amountsIn(stretch);
    const shares = sharesIn(stretch);
    if (labels.length === 1 && amounts.length === 0 && shares.length === 0) {
      // "We pay up to Rs 2,000 for road ambulance" prints the limit before the benefit.
      const before = sentence.slice(0, label.index);
      if (/\b(?:up\s?to|max\w*|limited|restricted|capped|per\s+day|of\s+(?:the\s+)?(?:sum\s+insured|si))\b/iu.test(before)) { amounts.push(...amountsIn(before)); shares.push(...sharesIn(before)); }
    }
    if (askedMinor === null) return amounts.length > 0 || shares.length > 0 || /\b(?:restricted|limited|capped)\b(?!\s+to\s+(?:the\s+)?(?:actuals?|sum\s+insured))/iu.test(stretch);
    // A share with its own printed amount beside it is settled by the amount; a share alone needs the sum insured, and with none it may be lower.
    if (amounts.length > 0) return amounts.some(amount => amount < askedMinor);
    return shares.some(share => !Number.isInteger(sumInsuredMinor) || (sumInsuredMinor * share) / 100 < askedMinor);
  });
}

const LINE_MAX = 150;
const DENIED_AT = /\b(?:not|no|never|neither|cannot|excluded|exclusions?|excl\w*\s*\d{1,2}|removed|withdrawn|rejected|borne)\b/giu;
const GRANTED_AT = new RegExp(String.raw`\b(?:${GRANTED}|cover|pay|reimburse|indemnify)\b`, 'giu');
const LIMIT_AT = /(?:\brs\.?|\binr|₹)?\s*\d[\d,]*(?:\.\d+)?\s*(?:%|per\b|\/-)?/giu;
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

/**
 * The first line of the person's own document that disagrees with the code verdict, or null.
 * clauses: [{ text, page, sectionPath? }] from the person's own documents only (the caller drops linked insurer wording).
 * waitHeld: the verdict has already read a waiting period for this benefit, so an exclusion that only lasts for the wait is not news.
 */
export function ownDisagreeingLine({ factKey, verdict, clauses, waitHeld = false, askedMinor = null, sumInsuredMinor = null }) {
  const found = OWN_LINE_TOPICS[factKey];
  if (!found || !Array.isArray(clauses)) return null;
  for (const clause of clauses) {
    if (!Number.isInteger(clause?.page) || clause.page < 1) continue;
    // A list item under "Exclusions:" has no verb of its own; the heading's denial holds until a sentence that has one.
    let heading = EXCLUSION_HEADING.test(String(clause.sectionPath?.[0] ?? ''));
    for (const sentence of sentencesOf(clause.text)) {
      const said = readSentence(sentence, found, { waitHeld, heading });
      const lower = verdict === 'covered' && !said.denies && found.limit && lowerLimit(sentence, found, { askedMinor, sumInsuredMinor });
      const opposite = verdict === 'covered' ? said.denies || lower
        : (said.grants && !said.denies && !ON_OPTION.test(sentence)) || (said.denies && ADDS_BACK.test(sentence));
      if (opposite) return Object.freeze({ clause, sentence, line: shownLine(sentence, found.words, lower ? LIMIT_AT : verdict === 'covered' ? DENIED_AT : GRANTED_AT), page: clause.page });
      if (/:$/.test(sentence) || EXCLUSION_HEADING.test(sentence) && sentence.split(' ').length <= 4) heading = EXCLUSION_HEADING.test(sentence);
      else if (!LIST_MARK.test(sentence) && [...sentence.matchAll(PREDICATE)].length > 0) heading = false;
    }
  }
  return null;
}
