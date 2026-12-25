// Ended policy (#844): which holdings in scope have a printed policy period that is over on the turn's date, and the words the person is shown.
// It exists because no holding status records an ended policy: the printed end date is the only signal, and code must not give a firm Yes past it.
// An end date is believed only when the reading is clearly this policy's own period (#844 R1): a schedule also prints dates of earlier
// policies, instalments and cards, so "ended" also needs the text around the printed date to be read and clean; anything unread means the
// policy counts as running (#844 Q4/Q7). Pure: the caller supplies `today` as YYYY-MM-DD and the clauses of the document.

const SERVED_STATUSES = new Set(['extracted_unverified', 'reviewed_reference', 'user_confirmed']);
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// The round trip rejects dates the calendar does not have (2025-02-30), which Date would otherwise roll forward.
const isCalendarDate = iso => typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso)
  && !Number.isNaN(Date.parse(iso)) && new Date(Date.parse(iso)).toISOString().slice(0, 10) === iso;

// The words that make a printed `end_date` row trusted. `opening` must start the quote; `never` anywhere in it cancels, because the row then
// names another date (an earlier policy, an instalment, a card). A bare "Expiry Date" is left out on purpose.
const END_DATE_LABEL_WORDS = Object.freeze({
  opening: /^(?:(?:(?:policy|cover|coverage|insurance|risk) )?end date|policy expiry date|policy expires on|cover ends on|policy valid (?:till|upto|up to|until)|period of insurance to)\b/i,
  never: /\b(?:previous|prior|last|expiring|old|rider|card|emi|instalment|premium|due|proposal|quotation|renewal)\b/i,
  // Whole-document guard (Q7). WHY not the single words of `never`: "premium" and "due" stand in every schedule.
  otherPolicy: /\b(?:(?:previous|prior|expiring|expired|earlier|last|old) (?:policy|insurer|insurance)|renewal of|renewed from|policy history|past policy)\b/i,
  // A period row counts in a document that mentions another policy only when it names itself as this policy's period.
  ownPeriod: /\b(?:policy period|period of insurance)\b.*\bto\b/i,
  // A start row with one of these words is a first-ever, multi-year or other item's start and cannot vouch for a bare "End Date" (Q3).
  notTermStart: /\b(?:inception|first|since|original|continuous|earliest|joining|rider|card|emi|instalment|premium)\b/i,
});
// How far above the printed date a heading is looked for (Q4).
const CONTEXT_LINES = 3;
const CONTEXT_CHARS = 300;
// A document longer than this is not read in part: a cut read could drop the words that keep the policy running.
const DOCUMENT_READ_LIMIT = 500_000;
// Document text is read only up to this length.
const QUOTE_READ_LIMIT = 200;
const PERIOD_KEYS = new Set(['end_date', 'policy_period', 'start_date']);
// A row that opens "End Date" names no policy, cover or insurance, so a rider, card or instalment block prints the same words.
const BARE_END_DATE = /^end date\b/i;
const DAY_MS = 86_400_000;

// A health policy runs one, two or three years; the end is the anniversary of the start or a day either side of it.
const isWholeTerm = (startIso, endIso) => [1, 2, 3].some(years => {
  const anniversary = new Date(Date.parse(startIso));
  anniversary.setUTCFullYear(anniversary.getUTCFullYear() + years);
  return Math.abs(Date.parse(endIso) - anniversary.getTime()) <= DAY_MS;
});

function trustedEnd(fact, places) {
  // A part-year "period" is an instalment, rider or short item, never the policy's own term (Q2).
  if (fact.factKey === 'policy_period') return isWholeTerm(fact.value?.startIso, fact.value?.endIso) ? fact.value.endIso : null;
  if (fact.factKey !== 'end_date') return null;
  const quote = String(places.get(fact.sourceIds?.[0])?.quote ?? '').slice(0, QUOTE_READ_LIMIT).normalize('NFKC').replace(/\s+/g, ' ').trim();
  return END_DATE_LABEL_WORDS.opening.test(quote) && !END_DATE_LABEL_WORDS.never.test(quote) ? fact.value?.iso : null;
}

const isBareEndRow = (fact, places) => fact.factKey === 'end_date' && BARE_END_DATE.test(String(places.get(fact.sourceIds?.[0])?.quote ?? '').slice(0, QUOTE_READ_LIMIT).trim().replace(/\s+/g, ' '));

const endOf = fact => (fact.factKey === 'end_date' ? fact.value?.iso : fact.factKey === 'policy_period' ? fact.value?.endIso : null);

const startOf = fact => (fact.factKey === 'start_date' ? fact.value?.iso : fact.factKey === 'policy_period' ? fact.value?.startIso : null);

/**
 * Map<holdingId, { endIso, fact, readings }> of the holdings whose latest trusted end date is before `today`; `readings` are every fact that
 * printed that date. The latest of several dates counts, so a renewal reading keeps a policy running. A holding is left out when any stored
 * end date of it is today or later, whatever its label (Q1), when its end date is missing, unreadable or untrusted, when a start date of it is
 * later than that end, or when its period readings are in open conflict. The result is a candidate list until `printedEndReadsCleanly`.
 */
export function endedPolicies({ facts = [], holdingIds = [], today, places = new Map(), conflicts = [] }) {
  // A fact or conflict with no holding can only belong to a policy when the turn has exactly one.
  const holdingOf = item => item.holdingId ?? (holdingIds.length === 1 ? holdingIds[0] : null);
  const disputed = new Set(conflicts.filter(item => PERIOD_KEYS.has(item.factKey)).map(holdingOf));
  const stillRunning = new Set(facts.filter(fact => isCalendarDate(endOf(fact)) && endOf(fact) >= today).map(holdingOf));
  const served = facts.filter(fact => SERVED_STATUSES.has(fact.status));
  const startsOf = holdingId => served.filter(fact => holdingOf(fact) === holdingId && isCalendarDate(startOf(fact)));
  const isTermStart = fact => !END_DATE_LABEL_WORDS.notTermStart.test(String(places.get(fact.sourceIds?.[0])?.quote ?? '').slice(0, QUOTE_READ_LIMIT));
  // A bare "End Date" is this policy's only when a start date of a term is read and the two close a whole term: a rider, card or instalment
  // block prints the same words. A lost notice is accepted; a running policy called ended is not.
  const believable = (fact, holdingId, endIso) => !isBareEndRow(fact, places)
    || startsOf(holdingId).some(start => isTermStart(start) && isWholeTerm(startOf(start), endIso));
  const latest = new Map();
  for (const fact of served) {
    const endIso = trustedEnd(fact, places);
    const holdingId = holdingOf(fact);
    if (!isCalendarDate(endIso) || !holdingIds.includes(holdingId) || disputed.has(holdingId) || stillRunning.has(holdingId) || !believable(fact, holdingId, endIso)) continue;
    const entry = latest.get(holdingId);
    if (entry?.endIso > endIso) continue;
    if (entry?.endIso === endIso) entry.readings.push(fact);
    else latest.set(holdingId, { endIso, fact, readings: [fact] });
  }
  const startsAfter = (holdingId, endIso) => startsOf(holdingId).some(fact => startOf(fact) > endIso);
  return new Map([...latest].filter(([holdingId, entry]) => entry.endIso < today && !startsAfter(holdingId, entry.endIso)));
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
  const aloneOnPage = ordered.filter(other => other.page === clause.page).length === 1;
  if (firstBlock(clause) === null) {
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
function textAbove(ordered, index, lines, lineNo, prefix) {
  const own = ordered[index];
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
    const above = linesOf(ordered[at]).slice(-(tableOpen ? CONTEXT_LINES : CONTEXT_LINES - count));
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
  let found = false;
  for (const [index, clause] of ordered.entries()) {
    if (clause.page !== page) continue;
    const lines = linesOf(clause);
    const joined = lines.join(' ');
    const lineStarts = [];
    let offset = 0;
    for (const line of lines) { lineStarts.push(offset); offset += line.length + 1; }
    let line = 0;
    for (let at = joined.indexOf(quote); at !== -1; at = joined.indexOf(quote, at + quote.length)) {
      while (line + 1 < lineStarts.length && lineStarts[line + 1] <= at) line += 1;
      const above = textAbove(ordered, index, lines, line, joined.slice(Math.max(lineStarts[line], at - CONTEXT_CHARS), at));
      if (above === null) return false;
      // The quote is one of the lines read: a period row is trusted whatever its label, and "Previous Policy Period: ..." is not this one.
      const read = `${above}\n${quote}`;
      if (END_DATE_LABEL_WORDS.never.test(read) || END_DATE_LABEL_WORDS.otherPolicy.test(read)) return false;
      found = true;
    }
  }
  return found;
}

/**
 * Whether the document that printed an end date was read and says nothing against it (Q4, Q7). `clauses`: [{ text, page, sectionPath, blockIndexes, clauseId }], all of
 * that one document. False for anything unread: no clauses, too long to read whole, or a quote that is not found. The words read stay here.
 */
export function printedEndReadsCleanly({ reading, place, clauses }) {
  const quote = oneSpace(String(place?.quote ?? '').slice(0, QUOTE_READ_LIMIT));
  if (quote === '' || !Array.isArray(clauses) || clauses.length === 0) return false;
  let left = DOCUMENT_READ_LIMIT;
  for (const clause of clauses) {
    if (typeof clause?.text !== 'string') return false;
    left -= clause.text.length;
    if (left < 0) return false;
  }
  const namesAnotherPolicy = END_DATE_LABEL_WORDS.otherPolicy.test(oneSpace(clauses.map(clause => `${clause.sectionPath?.[0] ?? ''}\n${clause.text}`).join('\n')));
  const namesItself = reading.factKey === 'policy_period' ? END_DATE_LABEL_WORDS.ownPeriod.test(quote) : !BARE_END_DATE.test(quote);
  return (!namesAnotherPolicy || namesItself) && quoteReadsCleanly(quote, place.page, clauses);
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
