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
export const listedWaitLead = label => `Your plan's wording lists ${label} under a waiting period:`; // FOR LEGAL REVIEW
