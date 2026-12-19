// #393 F3a: a named specific-wait condition ("cataract") printed as a list row under a waiting-period lead-in ("... 24 months of continuous coverage:
// a. Cataract b. Hernia ..."). Pure. Returns { line, label, focus } for the first such line, or null.
const CONDITIONS = Object.freeze([
  ['cataract', /\bcataract\b/i, 'cataract'], ['hernia', /\bhernia\b/i, 'hernia'], ['knee', /\bknee\b|\bjoint\s*replacement\b/i, 'joint replacement'],
  ['hip', /\bhip\s*replacement\b/i, 'joint replacement'], ['hysterectomy', /\bhysterectomy\b/i, 'hysterectomy'], ['piles', /\bpiles\b|\bhaemorrhoids?\b/i, 'piles'], ['tonsil', /\btonsil\w*/i, 'tonsil'],
]);
const ITEM = /(?:^|\s)\(?(?:[a-z]|[ivx]{1,4}|\d{1,2})[.)]\s+/gi;
// Non-global copy for the start-of-sentence check: a /g regex keeps lastIndex between .test() calls.
const ITEM_START = /^\(?(?:[a-z]|[ivx]{1,4}|\d{1,2})[.)]\s/i;
const DURATION = /\b\d{1,2}\s*(?:months?|years?)\b/i;
const WAIT_CUE = /\bwaiting\b|\bcontinuous\s+(?:coverage|cover)\b|\bexpiry\s+of\b/i;
const PERMANENT = /\bpermanent(?:ly)?\b/i;
export function listedConditionWait({ question, lines = [] }) {
  const asked = CONDITIONS.find(([, pattern]) => pattern.test(String(question ?? '')));
  if (!asked) return null;
  const [, , printedWord] = asked;
  const wordPattern = new RegExp(`\\b${printedWord.replace(/\s+/g, '\\s*')}`, 'i');
  for (const item of lines) {
    const text = String(item.line ?? '');
    // Shape B: one sentence that names the condition, a waiting cue and a duration.
    for (const sentence of text.split(/(?<=[.;])\s+/)) {
      if (wordPattern.test(sentence) && WAIT_CUE.test(sentence) && DURATION.test(sentence) && !PERMANENT.test(sentence) && !ITEM_START.test(sentence.trim())) {
        return { lines: [{ ...item, line: sentence.trim(), excluded: false }], label: printedWord, focus: [printedWord, sentence.match(DURATION)[0]] };
      }
    }
    const first = text.search(ITEM);
    if (first <= 0) continue;
    const lead = text.slice(0, first);
    if (!DURATION.test(lead) || !WAIT_CUE.test(lead) || PERMANENT.test(lead)) continue;
    const labels = [...text.slice(first).matchAll(ITEM)];
    const tail = text.slice(first);
    const rowTexts = labels.map((match, index) => tail.slice(match.index, labels[index + 1]?.index ?? tail.length).trim());
    const row = rowTexts.find(candidate => wordPattern.test(candidate));
    if (!row) continue;
    // Two exact pieces of the same printed block: the lead-in (with its duration) and the matching row. Neither is an exclusion line of its own.
    const leadText = lead.trim().replace(/^.*?(?=\bThe\b|\bExpenses\b)/, '') || lead.trim();
    return { lines: [{ ...item, line: leadText, excluded: false }, { ...item, line: row, excluded: false }], label: printedWord, focus: [printedWord, lead.match(DURATION)[0]] };
  }
  return null;
}
// P1: the listed condition a question names, as { label, pattern } (pattern matches the printed word), or null. Same closed list as listedConditionWait.
export function askedListedCondition(question) {
  const named = new Set(CONDITIONS.filter(([, pattern]) => pattern.test(String(question ?? ''))).map(([, , printedWord]) => printedWord));
  if (named.size !== 1) return null;
  const [printedWord] = named;
  // `asked`: the person's own words that named the condition ("knee" for the printed "joint replacement"), so a later "another illness" check can tell them from a second illness.
  const asked = CONDITIONS.filter(([, , word]) => word === printedWord).map(([, pattern]) => String(question ?? '').match(pattern)?.[0]).filter(Boolean);
  return { label: printedWord, asked, pattern: new RegExp(`\\b${printedWord.replace(/\s+/g, '\\s*')}`, 'i') };
}
// P1: a printed list row that names a condition, not a sub-limit, claim-document or amount line ("Cataract ... 25,000 per eye", "IOL sticker").
// Item labels ("2.", "xviii.", "b)") are removed first, so a list's own numbering is not read as an amount.
const ROW_LABELS = /(?:^|[\s(])(?:[a-z]|[ivxlc]{1,6}|\d{1,2})[.)]/gi;
const NOT_A_LIST_ROW = /[%₹]|\brs\b|\binr\b|\blimit|\bsub-?limit|\bsticker|\binvoice|\bclaims?\b|\bper\s+eye\b|\bpayable\b|\bexcept\b/i;
export const conditionListRow = line => { const text = String(line ?? '').replace(ROW_LABELS, ' '); return !/\d/.test(text) && !NOT_A_LIST_ROW.test(text); };
// P1: a line that splits a specific-wait list into tiers: "24/36 months" or a tier sub-heading "ii. 36 Months waiting period".
const WAIT_TIER = /\b\d{1,2}\s*\/\s*\d{1,2}\s*months?\b|^\s*\(?(?:[a-z]|[ivx]{1,4}|\d{1,2})[.)]\s*\d{1,2}\s*months?\s+waiting\s+period\b/i;
export const waitTierLine = line => WAIT_TIER.test(String(line ?? ''));
export const listedWaitLead = label => `Your plan's wording lists ${label} under a waiting period:`; // FOR LEGAL REVIEW
// The printed list row that proves a named condition sits on the held wait's list, plus whether a tier split on the held page (or the next one) means one
// held wait may not apply to that row. Shared by P1 (not-found replacement) and the F2b specified-wait lead so both read the wording the same way.
// Returns { printed, tiers }: `printed` is the wording line or null; `tiers` is only looked up once a row is found.
export async function printedListedWaitRow({ insurerWording, householdId, holdingIds, condition, heldPage }) {
  const printed = (await insurerWording.linesFor({ householdId, holdingIds, question: condition.label, rawQuestion: condition.label, limit: 10, mode: 'ranked' }))
    .find(item => condition.pattern.test(item.line) && conditionListRow(item.line) && !item.conditional && !item.excluded && (item.page === heldPage || item.page === heldPage + 1)) ?? null;
  const tiers = printed ? (await insurerWording.linesFor({ householdId, holdingIds, question: 'months waiting period', rawQuestion: 'months waiting period', limit: 20, mode: 'ranked' }))
    .some(item => (item.page === heldPage || item.page === heldPage + 1) && waitTierLine(item.line)) : false;
  return { printed, tiers };
}
