// Ended policy (#844): which holdings in scope have a printed policy period that is over on the turn's date, and the words the person is shown.
// It exists because no holding status records an ended policy: the printed end date is the only signal, and code must not give a firm Yes past it.
// The rule is deliberately narrow (N1 to N8): a schedule also prints dates of earlier policies, instalments, riders and cards, so a holding has
// ended only when one end date is stored and the whole document that printed it says nothing else. In doubt it counts as running: a lost notice
// is accepted, a running policy called ended is not. Pure: the caller supplies `today` as YYYY-MM-DD and the clauses of the document.

const SERVED_STATUSES = new Set(['extracted_unverified', 'reviewed_reference', 'user_confirmed']);
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// The round trip rejects dates the calendar does not have (2025-02-30), which Date would otherwise roll forward.
const isCalendarDate = iso => typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso)
  && !Number.isNaN(Date.parse(iso)) && new Date(Date.parse(iso)).toISOString().slice(0, 10) === iso;

const END_DATE_LABEL_WORDS = Object.freeze({
  // N2: an `end_date` row must open with a label that names the policy, cover, insurance or risk. A bare "End Date" names none of them.
  opening: /^(?:(?:policy|cover|coverage|insurance|risk) end date|policy expiry date|policy expires on|cover ends on|policy valid (?:till|upto|up to|until)|period of insurance to)\b/i,
  // Q4: not in the title or the lines above the printed date.
  never: /\b(?:previous|prior|last|expiring|old|rider|card|emi|instalment|premium|due|proposal|quotation|renewal)\b/i,
  // N6: not anywhere in the document.
  otherPolicy: /\b(?:previous|prev|preceding|prior|expiring|expired|erstwhile|ported|portability|rollover|roll-over|(?:earlier|last|old|past|existing) (?:policy|policies|insurer|insurance|cover|period)|renewal of|renewed from|renewed on|policy history|insurance history)\b/i,
  // N7: not anywhere on the page that prints the date.
  otherItem: /\b(?:rider|card|emi|instalment|installment|loan|proposal|quotation)\b/i,
});
// How far above the printed date a heading is looked for (Q4).
const CONTEXT_LINES = 3;
const CONTEXT_CHARS = 300;
// A document longer than this is not read in part: a cut read could drop the words that keep the policy running.
const DOCUMENT_READ_LIMIT = 500_000;
// A schedule prints its period a few times. A date line repeated more often is not read, which also bounds the work of the walk above each.
const QUOTE_PLACES_LIMIT = 20;
// Document text is read only up to this length.
const QUOTE_READ_LIMIT = 200;
const PERIOD_KEYS = new Set(['end_date', 'policy_period', 'start_date']);
const DAY_MS = 86_400_000;

// N8. The text read here has its white space collapsed, so one optional space stands around a separator.
const MONTH_WORD = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const SEPARATOR = '\\s?[\\/.\\-\\u2013\\u2014]\\s?';
const WORD_GAP = "[\\s\\/.,'\\u2019\\-\\u2013\\u2014]{0,3}";
const YEAR = '(\\d{4}|\\d{2})(?!\\d)';
const monthOf = word => MONTH_NAMES.findIndex(name => name.toLowerCase().startsWith(word.slice(0, 3).toLowerCase())) + 1;
// Each printed form, with the readings of it as [month, day, year]. Day and month swapped count as well, so no layout is guessed.
const DATE_FORMS = [
  [new RegExp(`(?<!\\d)(\\d{1,2})${SEPARATOR}(\\d{1,2})${SEPARATOR}${YEAR}`, 'g'), ([, a, b, year]) => [[+a, +b, year], [+b, +a, year]]],
  [new RegExp(`(?<!\\d)(\\d{4})${SEPARATOR}(\\d{1,2})${SEPARATOR}(\\d{1,2})(?!\\d)`, 'g'), ([, year, a, b]) => [[+a, +b, year], [+b, +a, year]]],
  [new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?${WORD_GAP}${MONTH_WORD}${WORD_GAP}${YEAR}`, 'gi'), ([, day, month, year]) => [[monthOf(month), +day, year]]],
  [new RegExp(`\\b${MONTH_WORD}${WORD_GAP}(\\d{1,2})(?!\\d)(?:st|nd|rd|th)?${WORD_GAP}${YEAR}`, 'gi'), ([, month, day, year]) => [[monthOf(month), +day, year]]],
];

// N8: a running schedule nearly always prints its own end date, even when the reader missed it. True for a date of `today` or later, or a year
// after today's standing alone or inside a date.
function printsTodayOrLater(text, today) {
  const thisYear = Number(today.slice(0, 4));
  const todayDay = Number(today.slice(5, 7)) * 100 + Number(today.slice(8, 10));
  for (const [found] of text.matchAll(/(?<!\d)\d{4}(?!\d)/g)) if (Number(found) > thisYear && Number(found) <= thisYear + 10) return true;
  // A two digit year is this century unless it would lie more than ten years ahead.
  const fullYear = year => (year.length === 4 ? Number(year) : Number(year) + (Number(year) <= (thisYear % 100) + 10 ? 2000 : 1900));
  for (const [pattern, readings] of DATE_FORMS) {
    for (const match of text.matchAll(pattern)) {
      for (const [month, day, printedYear] of readings(match)) {
        const year = fullYear(printedYear);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && (year > thisYear || (year === thisYear && month * 100 + day >= todayDay))) return true;
      }
    }
  }
  return false;
}

// A health policy runs one, two or three years; the end is the anniversary of the start or a day either side of it.
const isWholeTerm = (startIso, endIso) => [1, 2, 3].some(years => {
  const anniversary = new Date(Date.parse(startIso));
  anniversary.setUTCFullYear(anniversary.getUTCFullYear() + years);
  return Math.abs(Date.parse(endIso) - anniversary.getTime()) <= DAY_MS;
});

// N2: the end date of the one stored end reading, or null when its row cannot speak for the policy. Label and date stand on one line.
function policyEnd(fact, places, hasStartDate) {
  const printed = String(places.get(fact.sourceIds?.[0])?.quote ?? '').slice(0, QUOTE_READ_LIMIT).normalize('NFKC').trim();
  if (/[\r\n]/.test(printed)) return null;
  if (fact.factKey === 'policy_period') return fact.value?.endIso;
  return hasStartDate && /\d/.test(printed) && END_DATE_LABEL_WORDS.opening.test(printed.replace(/\s+/g, ' ')) ? fact.value?.iso : null;
}

const startOf = fact => (fact.factKey === 'start_date' ? fact.value?.iso : fact.factKey === 'policy_period' ? fact.value?.startIso : null);

/**
 * Map<holdingId, { endIso, fact }> of the holdings that N1 to N4 show as ended before `today`: exactly one stored end reading (`end_date` and
 * `policy_period` counted together) and no conflict on the period readings, a row that names this policy, a whole term of one to three years
 * from every stored start, and an end before today. `stored` holds every stored reading of the period keys: `facts` holds one resolved value
 * per key, which would hide a second stored date. The result is a candidate list until `printedEndReadsCleanly`.
 */
export function endedPolicies({ facts = [], stored = facts, holdingIds = [], today, places = new Map(), conflicts = [] }) {
  // A fact or conflict with no holding can only belong to a policy when the turn has exactly one.
  const holdingOf = item => item.holdingId ?? (holdingIds.length === 1 ? holdingIds[0] : null);
  const disputed = new Set(conflicts.filter(item => PERIOD_KEYS.has(item.factKey)).map(holdingOf));
  const ended = new Map();
  for (const holdingId of holdingIds) {
    const own = facts.filter(fact => holdingOf(fact) === holdingId && PERIOD_KEYS.has(fact.factKey));
    const ends = own.filter(fact => fact.factKey !== 'start_date');
    const storedOwn = stored.filter(item => holdingOf(item) === holdingId && PERIOD_KEYS.has(item.factKey));
    if (disputed.has(holdingId) || ends.length !== 1 || !SERVED_STATUSES.has(ends[0].status) || storedOwn.filter(item => item.factKey !== 'start_date').length !== 1) continue;
    const [fact] = ends;
    const starts = [...own, ...storedOwn].map(startOf).filter(start => start !== null && start !== undefined);
    const endIso = policyEnd(fact, places, own.some(item => item.factKey === 'start_date'));
    if (!isCalendarDate(endIso) || endIso >= today || starts.length === 0) continue;
    if (starts.every(start => isCalendarDate(start) && start === starts[0]) && isWholeTerm(starts[0], endIso)) ended.set(holdingId, { endIso, fact });
  }
  return ended;
}

const oneSpace = text => text.normalize('NFKC').replace(/\s+/g, ' ').trim();

const linesOf = clause => clause.text.normalize('NFKC').split(/[\r\n]+/).map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
const titleOf = clause => oneSpace(clause.sectionPath?.[0] ?? '');
const firstBlock = clause => clause.blockIndexes?.[0] ?? null;
const partOf = clause => Number(/-part(\d+)$/.exec(clause.clauseId ?? '')?.[1] ?? 1);
const inDocumentOrder = clauses => [...clauses].sort((a, b) => a.page - b.page || (firstBlock(a) ?? 0) - (firstBlock(b) ?? 0) || partOf(a) - partOf(b));

// Where the walk up from `ordered[index]` goes next: the clause before it, `start` when nothing is above, or `unread` when what is above
// cannot be known (no block index, or blocks that no clause holds stand between the two).
function clauseBefore(ordered, index) {
  const clause = ordered[index];
  if (firstBlock(clause) === null) {
    const aloneOnPage = ordered.filter(other => other.page === clause.page).length === 1;
    // A page stored as one clause with no block index starts there when its own heading line stands in it.
    return aloneOnPage && titleOf(clause) !== '' && linesOf(clause).includes(titleOf(clause)) ? { start: true } : { unread: true };
  }
  // A first clause that does not open at the first block has unread blocks above it (a dropped page header or image).
  if (index === 0) return clause.page === 1 && firstBlock(clause) === 0 ? { start: true } : { unread: true };
  const before = ordered[index - 1];
  if (firstBlock(before) === null) return { unread: true };
  const follows = before.page === clause.page ? firstBlock(clause) <= before.blockIndexes.at(-1) + 1 : before.page === clause.page - 1 && firstBlock(clause) === 0;
  return follows ? { index: index - 1 } : { unread: true };
}

// The document's lines above one place the quote is printed, the titles of the clauses read included; null when they cannot be read.
// A table row (cells joined with "|") also reads its table's header row and the block right before the table, however far up they are.
function textAbove(ordered, index, linesAt, lineNo, prefix) {
  const own = ordered[index];
  const lines = linesAt(index);
  const near = lines.slice(Math.max(0, lineNo - CONTEXT_LINES), lineNo);
  const read = [titleOf(own), [...near, prefix].join(' ').slice(-CONTEXT_CHARS)];
  let tableOpen = lines[lineNo].includes('|');
  if (tableOpen) read.push(lines[0]);
  let count = near.length;
  let chars = [...near, prefix].join(' ').length;
  for (let at = index; tableOpen || (count < CONTEXT_LINES && chars < CONTEXT_CHARS);) {
    const step = clauseBefore(ordered, at);
    if (step.unread) return null;
    if (step.start) break;
    at = step.index;
    const above = linesAt(at).slice(-(tableOpen ? CONTEXT_LINES : CONTEXT_LINES - count));
    const joined = above.join(' ').slice(-(tableOpen ? CONTEXT_CHARS : CONTEXT_CHARS - chars));
    read.push(titleOf(ordered[at]), joined);
    count += above.length;
    chars += joined.length;
    // The parts of one split table share a block; the block before the table is the first one that does not.
    if (ordered[at].page !== own.page || firstBlock(ordered[at]) !== firstBlock(own)) tableOpen = false;
  }
  return read.join('\n');
}

// True when the reading's quote is found on its page and nothing above any place it is printed names another policy or item.
function quoteReadsCleanly(quote, page, clauses) {
  const ordered = inDocumentOrder(clauses);
  const split = new Map();
  const linesAt = index => split.get(index) ?? split.set(index, linesOf(ordered[index])).get(index);
  let found = 0;
  for (const [index, clause] of ordered.entries()) {
    if (clause.page !== page) continue;
    const lines = linesAt(index);
    const joined = lines.join(' ');
    const lineStarts = [];
    let offset = 0;
    for (const line of lines) { lineStarts.push(offset); offset += line.length + 1; }
    let line = 0;
    for (let at = joined.indexOf(quote); at !== -1; at = joined.indexOf(quote, at + quote.length)) {
      while (line + 1 < lineStarts.length && lineStarts[line + 1] <= at) line += 1;
      const above = textAbove(ordered, index, linesAt, line, joined.slice(Math.max(lineStarts[line], at - CONTEXT_CHARS), at));
      if (above === null || found === QUOTE_PLACES_LIMIT) return false;
      // The quote is one of the lines read: a period row is trusted whatever its label, and "Previous Policy Period: ..." is not this one.
      const read = `${above}\n${quote}`;
      if (END_DATE_LABEL_WORDS.never.test(read)) return false;
      found += 1;
    }
  }
  return found > 0;
}

/**
 * Whether the whole document that printed an end date was read and says nothing against it (N5 to N8, Q4). `clauses`: [{ text, page,
 * sectionPath, blockIndexes, clauseId }], all of that one document. False for anything unread: no clauses, too long to read whole, or a quote
 * that is not found. The words read stay here.
 */
export function printedEndReadsCleanly({ place, clauses, today }) {
  const quote = oneSpace(String(place?.quote ?? '').slice(0, QUOTE_READ_LIMIT));
  if (quote === '' || !Array.isArray(clauses) || clauses.length === 0) return false;
  let left = DOCUMENT_READ_LIMIT;
  for (const clause of clauses) {
    if (typeof clause?.text !== 'string') return false;
    left -= clause.text.length;
    if (left < 0) return false;
  }
  const textOf = list => oneSpace(list.map(clause => `${clause.sectionPath?.[0] ?? ''}\n${clause.text}`).join('\n'));
  const whole = textOf(clauses);
  return !END_DATE_LABEL_WORDS.otherPolicy.test(whole)
    && !END_DATE_LABEL_WORDS.otherItem.test(textOf(clauses.filter(clause => clause.page === place.page)))
    && !printsTodayOrLater(whole, today)
    && quoteReadsCleanly(quote, place.page, clauses);
}

/** The end dates and their facts in the shape a rule result carries them, so the answer guard can ground the printed date. */
export function endedEvidence(entries) {
  return { values: entries.map(entry => ({ kind: 'date', iso: entry.endIso })), inputs: entries.map(entry => ({ factId: entry.fact.sourceIds[0], tier: entry.fact.sourceTier, status: entry.fact.status })) };
}

/** FOR LEGAL REVIEW. The notice for one ended policy; `policyName` is given when the answer has to say which policy. */
export function endedPolicySentence({ endIso, policyName = null }) {
  const [year, month, day] = endIso.split('-').map(Number);
  const sentence = `The policy period in your documents ended on ${day} ${MONTH_NAMES[month - 1]} ${year}. If you renewed, there may be a newer schedule that I have not seen.`;
  return policyName ? `${policyName}: ${sentence}` : sentence;
}

/** FOR LEGAL REVIEW. Served in place of a claim amount worked out from an ended policy. */
export const ENDED_NO_AMOUNT_LINE = 'I cannot work out a claim amount from a policy that has ended.';
