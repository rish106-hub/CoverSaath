// Over-cap bill detection for chat (S3b). A person who says "bill 18 lakh, sum insured 15 lakh" is asking what happens above the cover; the facts that answer
// that are the held sum insured, restoration and the no-claim bonus. This module is pure: it only decides whether a question is such a bill question and which
// fact keys and wording terms to add. The service applies it after every decline, so it never answers a question a decline already owns.
// WHY a separate module and not classifyChatMessage: adding the keys there would make `namesTopic` true and stop the PAYOUT_CALC pointer from firing.

import { POLICY_FACT_KEY_NAMES } from '../../contracts/policy-facts.js';

// Derived from the registry so a new no-claim-bonus key joins automatically; never hand-listed.
export const OVER_CAP_FACT_KEYS = Object.freeze(['sum_insured', 'restoration_available', 'clause_restoration', ...POLICY_FACT_KEY_NAMES.filter(key => key.startsWith('ncb_'))]);

// Added to the ranked insurer wording query only (never the floor query), so the restoration and bonus lines can rank without diluting the relevance floor.
export const OVER_CAP_RANKED_TERMS = 'sum insured restoration recharge exhausted no claim bonus cumulative bonus';

const BILL_WORD = /\b(?:bills?|billed|expenses?|costs?|charges?|estimate|kharch[aei]?|treatment|hospitali[sz](?:ed|ation)|surgery|operation|claim)\b/i;
const UNIT_RUPEES = Object.freeze({ lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, l: 1e5, crore: 1e7, crores: 1e7, cr: 1e7, k: 1e3, thousand: 1e3, hazaar: 1e3 });
// A number counts as an amount only with a currency prefix, a unit suffix or Indian/Western comma grouping. Bare digits are years, phone numbers and ids.
const AMOUNT = /(?<prefix>(?:\b(?:rs|inr|rupees?)\b\.?|₹)\s*)?(?<number>\d+(?:,\d+)*(?:\.\d+)?)(?:\s*(?<unit>lakhs|lakh|lacs|lac|crores|crore|cr|thousand|hazaar|k|l)\b)?/giu;
const GROUPED = /^\d{1,3}(?:,\d{2,3})+(?:\.\d+)?$/;

// A number right after one of these words is an identifier (claim number, policy number, id), not money.
const IDENTIFIER_BEFORE = /\b(?:number|no\.?|id|policy)\s*[:#-]?\s*$/i;
// The person's own cover, not a bill: a cover word within the 3 words before the amount ("my cover is 15 lakh", "sum insured 15 lakh") or the 2 words
// after it ("15 lakh cover"). The window is asymmetric on purpose: "bill 18 lakh and my cover is 15 lakh" must keep 18 lakh as the bill.
const COVER_WORD = /\b(?:cover|si|insured)\b/i;
const wordsOf = text => text.match(/[\p{L}\p{N}]+/gu) ?? [];

function amountsIn(text) {
  const amounts = [];
  const source = String(text ?? '').normalize('NFKC');
  for (const match of source.matchAll(AMOUNT)) {
    const { prefix, number, unit } = match.groups;
    if (!prefix && !unit && !GROUPED.test(number)) continue;
    if (IDENTIFIER_BEFORE.test(source.slice(0, match.index))) continue;
    const rupees = Number(number.replace(/,/g, '')) * (unit ? UNIT_RUPEES[unit.toLowerCase()] : 1);
    if (!Number.isFinite(rupees)) continue;
    const before = wordsOf(source.slice(0, match.index)).slice(-3).join(' ');
    const after = wordsOf(source.slice(match.index + match[0].length)).slice(0, 2).join(' ');
    amounts.push({ minor: Math.round(rupees * 100), isCover: COVER_WORD.test(before) || COVER_WORD.test(after) });
  }
  return amounts;
}

/** Every amount in the text as integer paise (identifier numbers excluded). */
export function askedAmountsMinor(text) {
  return amountsIn(text).map(amount => amount.minor);
}

/** True when the person names a bill above the largest held sum insured. `facts` are the household's current facts (`{ factKey, value: { amountMinor } }`). */
export function isOverCapQuestion({ question, facts }) {
  if (!BILL_WORD.test(String(question ?? ''))) return false;
  const held = (facts ?? []).filter(fact => fact.factKey === 'sum_insured' && Number.isFinite(fact.value?.amountMinor)).map(fact => fact.value.amountMinor);
  if (held.length === 0) return false;
  const bills = amountsIn(question).filter(amount => !amount.isCover).map(amount => amount.minor);
  return bills.length > 0 && Math.max(...bills) > Math.max(...held);
}
