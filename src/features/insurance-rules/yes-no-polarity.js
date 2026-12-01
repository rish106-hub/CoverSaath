import { contentTerms, WEAK } from './clause-answer.js';

// B6. A code-owned "No" for a yes/no coverage question, decided only by an IRDAI standard exclusion code ("Code - Excl17") printed on a shown
// insurer line. Never "Yes" from wording lines (a list item loses its lead-in), never "the documents don't say" when lines exist.
const YES_NO_OPENER = /^\s*(is|are|does|do|will|can|would)\b/i;
const COVER_WORD = /\bcover(ed|s)?\b|\binclud|\bpay(able)?\b/i;
const EXCLUSION_CODE = /\bCode\s*[–—-]\s*Excl\d{2}\b/;
const CARVE_OUT = /\bunless\b|\bexcept\b|\bother than\b|\bas a professional\b|\bprovided\b|\bhowever\b|\bsubject to\b|\bconditions?\b|\bonly if\b|\bsave\b|\bdoes not fulfil\b|\bnecessitated\b/i;
// A question that asks about an exclusion, a need, a wait, a limit or a process is not a yes/no coverage question for this rule.
const NOT_COVERAGE_ASK = /exclu|not\s+(covered|payable)|exception|need|wait|limit|how\s+(much|long)|pre-?auth|process|document/i;
// Frame words that name no topic: never enough to match a coded exclusion line.
const GENERIC = /^(?:treatment|expens|surg|hospitalis|exclu|payabl|wait|period|accident|injur|anything|cover|polic|claim|benefit|medical|procedure|drug)|^eye$/;
const FRAME = /^(treatment|expens|hospitalis|exclu|payabl|wait|period|anything|cover|polic|claim|benefit|medical|procedure|drug)/;

// FOR LEGAL REVIEW: draft wording, not final. Never "you are not covered" or "your claim will be rejected".
const NO_TEXT = page => `No — the insurer's wording lists this as an exclusion${page ? ` (page ${page})` : ''}.`;
const NO_EXCEPTIONS_TEXT = page => `No, with exceptions — the insurer's wording lists this as an exclusion, with exceptions in the insurer's wording${page ? ` (page ${page})` : ''}.`;

// The same two sentences in a reason form, for a card that leads with the code-owned "Depends - check with your insurer." (ADR 0045 D3: insurer wording never backs
// a Yes or No, so the coded exclusion becomes the reason of a Depends). The old forms above stay byte-identical for the switch-off path.
export const NO_REASON = page => `The insurer's wording lists this as an exclusion${page ? ` (page ${page})` : ''}.`;
export const NO_EXCEPTIONS_REASON = page => `The insurer's wording lists this as an exclusion, with exceptions in the insurer's wording${page ? ` (page ${page})` : ''}.`;

export const isYesNoQuestion = question => YES_NO_OPENER.test(String(question ?? '')) && COVER_WORD.test(String(question ?? ''));

const carries = (line, terms) => { const have = new Set(contentTerms(line)); return terms.length > 0 && terms.every(term => have.has(term)); };

/** `{ polarity: 'no' | 'yes' | null, text, reason, page }`. 'yes' is never returned; text and reason are '' when polarity is null. */
export function polarityLine({ question, lines }) {
  const none = { polarity: null, text: '', reason: '', page: null };
  if (!isYesNoQuestion(question) || !Array.isArray(lines) || lines.length === 0) return none;
  if (NOT_COVERAGE_ASK.test(String(question))) return none;
  const all = contentTerms(question);
  const terms = all.filter(term => !GENERIC.test(term) && !WEAK.has(term));
  if (terms.length === 0) return none;
  const coded = lines.filter(item => EXCLUSION_CODE.test(String(item?.line ?? '')) && carries(item.line, terms));
  if (coded.length === 0) return none;
  const benefit = lines.some(item => !EXCLUSION_CODE.test(String(item?.line ?? '')) && !item?.excluded && carries(String(item?.line ?? ''), terms));
  if (benefit) return none;
  const hit = coded[0];
  const page = hit.page ?? null;
  const carve = CARVE_OUT.exec(hit.line);
  if (carve) {
    // The asked case may be the exception itself: a question term printed after the carve-out word means no polarity line.
    const after = new Set(contentTerms(hit.line.slice(carve.index + carve[0].length)));
    if (all.some(term => !FRAME.test(term) && !WEAK.has(term) && after.has(term))) return none;
  }
  const exceptions = Boolean(carve);
  return { polarity: 'no', text: exceptions ? NO_EXCEPTIONS_TEXT(page) : NO_TEXT(page), reason: exceptions ? NO_EXCEPTIONS_REASON(page) : NO_REASON(page), page };
}
