// Is this message a coverage yes/no question?. Pure and closed: fixed word lists, no model. The chat service adds a code-owned verdict lead
// ("Yes." / "No." / "Depends - check with your insurer.") only to a question this rule accepts. When the shape is unclear there is no lead: no lead is
// better than a wrong lead. Value questions ("What is my sum insured?"), limitation questions ("Is there a co-payment?") and "excluded" inversions are not shaped.
// The question is judged by its LAST sentence, because a story comes first and the ask comes last ("My father is 62 ... will the claim be paid?").

import { foldIndicDigits } from './indic-digits.js';

const EN_OPENER = /(?:^|[,;]\s*)(?:(?:and|so|but|also|then)\s+)?(?:is|are|does|do|did|will|would|can|could|shall|am|has|have)\b/i;
const HI_MARKER = /\bkya\b|\b(?:hoga|hogi|honge|milega|milegi|milenge)\s*(?:kya\s*)?[?.!]*\s*$|\b(?:hota|hoti)\s+hai\b/i;
const VALUE = /\bkya\s+hai\b|\bprocess\b|\bnumber\b|\bhelpline\b|\b(?:what|which|when|where|who|how|kitn[aie]|kab|kaun|kahan|kaise|kis|kisko)\b/i;
const COVER = /\bcover(?:s|ed|age)?\b|\binclud\w*|\bpa(?:y|ys|id|yable)\b|\breimburs\w*|\bmil(?:ega|egi|enge)\b|\bclaim\b/i;
const INVERT = /\bexclu\w*|\bnot\s+(?:covered|payable|paid|included)\b|\bcover\s+nahi\b|\bnahi\s+(?:milega|hoga)\b/i;
// WHY "cap" and "limit" stay here: "Does the policy pay for a single room stay, and is there a daily cap?" is a known miss kept on purpose (design risk R2).
const LIMIT = /\bco-?\s?pay\w*|\bdeductible\b|\bhissa\b|\bkhud\b|\bjeb\b|\bown\s+pocket\b|\bwaiting\b|\bsub-?\s?limit\b|\bcap\b|\blimit\b/i;

export const lastAsk = question => {
  const parts = String(question ?? '').normalize('NFKC').split(/(?<=[.?!])\s+/).map(part => part.trim()).filter(Boolean);
  return parts.at(-1) ?? '';
};

const CLARIFIER = /^(?:i\s+mean|matlab|meaning|i\.e\.|that\s+is|specifically)\b/i;
// A question followed by one clarifier sentence ("Is maternity covered? I mean childbirth and delivery expenses.") is judged as one ask.
export const verdictAsk = question => {
  const parts = String(question ?? '').normalize('NFKC').split(/(?<=[.?!])\s+/).map(part => part.trim()).filter(Boolean);
  const last = parts.at(-1) ?? '';
  if (parts.length < 2 || /\?\s*$/.test(last) || !CLARIFIER.test(last) || VALUE.test(last)) return last;
  const prev = parts.at(-2);
  return /\?\s*$/.test(prev) ? `${prev} ${last}` : last;
};

export const isVerdictQuestion = question => {
  const ask = verdictAsk(question);
  return (EN_OPENER.test(ask) || HI_MARKER.test(ask)) && !VALUE.test(ask) && COVER.test(ask) && !INVERT.test(ask) && !LIMIT.test(ask);
};

// A limitation yes/no ask ("Is there a co-payment?") gets no code verdict lead, so the model's own Yes/No opener is removed instead (R28-1).
export const isLimitYesNoQuestion = question => {
  const ask = verdictAsk(question);
  return (EN_OPENER.test(ask) || HI_MARKER.test(ask)) && !VALUE.test(ask) && LIMIT.test(ask);
};

// D6 claim line: a verdict question that also names a claim, payment or reimbursement (the whole question, not only its last sentence).
const CLAIM_SHAPE = /\b(?:claims?|paid|pays?|payable|reimburs\w*|settle\w*|approv\w*|mil(?:ega|egi|enge)|de(?:ga|gi))\b/i;
export const isClaimShaped = question => CLAIM_SHAPE.test(String(question ?? '').normalize('NFKC'));

// Cross-cutting money conditions (a co-payment or deductible) apply only to a "fully paid" question.
// WHY "100%" sits outside the \b group: a word boundary after "%" needs a word character next, so "100% covered" and "covered 100%?" would miss. The digit lookahead keeps "1100%" out.
export const FULL_ASK = /\b(?:full|fully|whole|entire|complete|poora|pura|poori|puri)\b|100\s*%(?!\d)|\bwithout\s+(?:any\s+)?deduction|\bno\s+deduction|\bin\s+full\b/i;

// #844 D1: words that ask for more than "is it covered". A printed "Covered" or a printed amount does not answer them, so code gives no firm Yes unless the
// printed value backs the word (fact-verdict.js). Closed lists, two classes: `full` (the whole bill, no limit) and `count` (how many times, how often).
// WHY counts need a counted noun, "times" or "baar" beside the number: a bare number is an amount, an age, a date or a policy year (D3), never a count.
const START = String.raw`(?<![\p{L}\p{M}\p{N}])`;
const END = String.raw`(?![\p{L}\p{M}\p{N}])`;
// "My whole family" names who is asking, not how much is paid.
const NOT_FAMILY = String.raw`(?![\s-]+(?:family|parivaa?r|household)(?!\p{L}))`;
const closedWords = parts => new RegExp(`${START}(?:${parts.join('|')})${END}`, 'iu');
const MONEY_NOUN = String.raw`(?:expenses?|costs?|charges?|bills?|money|amounts?|fees?|payments?|kharch[aeo]?|paisa|paise|rupa?y[ae]|rupees?|hospital\s+bills?)`;
const USE_NOUN = String.raw`(?:deliver(?:y|ies)|pregnanc(?:y|ies)|child\s?births?|births?|claims?|trips?|rides?|sessions?|visits?|admissions?|hospitali[sz]ations?|surger(?:y|ies)|procedures?|operations?|treatments?|restorations?|refills?|recharges?|reinstatements?|ambulances?|c-?\s?sections?|ca?esareans?)`;
const USE_KIND = String.raw`(?:(?:normal|c-?\s?section|caesarean|maternity|ambulance|day-?\s?care|hospital|separate|different)\s+)?`;
// WHY two digits and no currency mark before them: "Rs 500 ambulance charges" and "Rs 4,000 ambulance" name an amount.
const NUMBER = String.raw`(?:(?<!\d[,.]|(?:rs\.?|inr|₹)\s*)\d{1,2}|two|three|four|five|six|seven|eight|nine|ten|teen|ch?aar|paa?nch)`;
const ORDINAL = String.raw`(?:second|third|fourth|fifth|2nd|3rd|\d{1,2}th|another|subsequent|repeat|d(?:oo|u)sr[aei]|t(?:ee|i)sr[aei])`;
export const ASK_QUALIFIERS = Object.freeze({
  full: closedWords([
    // WHY the look-ahead: "full term delivery" names a kind of delivery, and "complete 2 years" is a policy age.
    String.raw`(?<!\bhospital\s(?:is|was)\s)ful{1,3}(?:y|ly)?(?![\s-]+(?:term|time|name|body|family)(?!\p{L}))`, String.raw`whole${NOT_FAMILY}`, String.raw`entire(?:ly)?${NOT_FAMILY}`, String.raw`complete(?:ly)?(?!\s+\d)${NOT_FAMILY}`, 'totally', 'everything', String.raw`sab\s+kuch`,
    String.raw`total\s+${MONEY_NOUN}`, String.raw`all\s+(?:of\s+)?(?:the\s+|my\s+|our\s+)?(?:[\p{L}-]+\s+){0,2}${MONEY_NOUN}`, String.raw`every\s+(?:single\s+)?${MONEY_NOUN}`,
    String.raw`(?:100|hundred|sau)\s*(?:%|per\s?cent|pratishat|fis?adi|taka)`,
    // A share of the benefit itself ("80% of the bill covered"); a co-payment share is another figure.
    String.raw`\d{1,3}\s*(?:%|per\s?cent)(?!\s*(?:co-?\s?pay|deductible))(?:\s+[\p{L}-]+){0,6}\s+(?:covered|cover|paid|payable|reimbursed|milega|milegi)`,
    'unlimited', 'limitless', 'uncapped', String.raw`(?:without|no|zero|bina)\s+(?:any\s+|a\s+|koi\s+|kisi\s+)?(?:upper\s+|daily\s+|maximum\s+)?(?:limits?|caps?|capping|sub-?\s?limits?|ceiling|deductions?|restrictions?)`,
    String.raw`(?:limit|cap)\s+(?:nahi|nahin|nhi)`, String.raw`nothing\s+to\s+pay`, String.raw`free\s+of\s+(?:cost|charge)`, String.raw`(?:at\s+)?(?:no|zero)\s+cost`, String.raw`ek\s+(?:rupa?y[ae]|paisa)\s+bhi`,
    String.raw`(?:poora|pura|poori|puri|poore)${NOT_FAMILY}`, String.raw`pure\s+${MONEY_NOUN}`, String.raw`sa{1,2}r[aei]\s+${MONEY_NOUN}`,
    'पूरा', 'पूरी', 'पूरे', 'असीमित', String.raw`सार[ाेी]\s+(?:खर्च\p{M}*|पैस\p{M}*|बिल)`, String.raw`बिना\s+(?:किसी\s+)?(?:लिमिट|सीमा)`,
  ]),
  count: closedWords([
    // "once I am admitted" is "after", not a count. WHY no number before "procedures": "5 day care procedures" names the benefit, not how often it pays.
    String.raw`(?<!at\s)once(?!\s+(?:i|we|he|she|it|they|you|my|our|his|her|the|this|that|its|their|admitted|discharged|approved|used|exhausted|over|done|completed)(?!\p{L}))`,
    'twice', 'thrice', 'again', 'repeat(?:ed|edly|s)?', 'always', 'frequen(?:t|tly|cy)', 'often', 'times', String.raw`\d{1,2}\s?x`, String.raw`back\s+to\s+back`, String.raw`both\s+ways`, String.raw`to\s+and\s+fro`, String.raw`(?:round|return)\s+trips?`,
    String.raw`(?:each|every(?:\s+single)?|another|next|one|single|second|third|fourth|fifth|2nd|3rd|\d{1,2}th)\s+time`, String.raw`how\s+many`, String.raw`any\s+number\s+of`, String.raw`more\s+than\s+(?:one|two|three|\d{1,2}(?!\s*(?:%|years?|yrs?|months?|days?|hours?|hrs?|lakhs?|crores?|k)))`,
    String.raw`(?:per|each|every|har|prati|same|one\s+single)\s+(?:policy\s+)?(?:year|annum|month|week|saal|sal|varsh|mahin[ae]|haft[ae])`, String.raw`\d[\d,]{0,14}\s*(?:\/-)?\s*(?:a|an|\/)\s*(?:year|month|week)`,
    String.raw`(?:yearly|annually|monthly|weekly|salana)(?!\s+(?:premium|policy|plan|renewal|payment|income|check))`,
    String.raw`(?:per|each|every|har|prati)\s+${USE_KIND}${USE_NOUN}`, String.raw`(?:${ORDINAL})\s+${USE_KIND}(?:${USE_NOUN}|child|baby|bachch[aeio])`,
    String.raw`(?:${NUMBER}|both|dono|multiple|many|several|few|kai|couple\s+of|unlimited)\s+(?!(?:day-?\s?care\s+)?procedures?(?!\p{L}))${USE_KIND}${USE_NOUN}`, String.raw`do\s+(?:deliver(?:y|ies)|claims?|bachch\p{L}+|operations?)\s+(?:ke|ka|ki|ko|me|mein|tak|honge)`,
    String.raw`ba{2,}r(?:[\s-]*ba{1,2}r)*`, String.raw`(?:do|teen|ch?aar|har|kitni|ek|kai|bar|d(?:oo|u)sri|\d{1,2})\s+bar`, String.raw`kitn[ei]\s+(?:times?|claims?|deliver(?:y|ies))`, String.raw`d[ou]ba{1,2}ra`, String.raw`(?:phir|fir)\s+se`, 'hamesha',
    'बार', 'बार-बार', 'दोबारा', 'दुबारा', 'हमेशा', String.raw`हर\s+(?:साल|महीने)`, String.raw`फिर\s+से`,
  ]),
});

// The text read per call part. WHY: the printed quote comes from an uploaded PDF; a chat message is at most 1,000 characters, so none is cut.
const QUALIFIER_TEXT_MAX = 2000;

/** Which qualifier classes any of the texts holds. Checked over every text whole (fail safe): a qualifier outside the last sentence still counts. */
export function askQualifiers(...texts) {
  const read = texts.filter(text => typeof text === 'string').map(text => foldIndicDigits(text.slice(0, QUALIFIER_TEXT_MAX).normalize('NFKC').slice(0, QUALIFIER_TEXT_MAX).replace(/\p{Cf}/gu, '')));
  return { full: read.some(text => ASK_QUALIFIERS.full.test(text)), count: read.some(text => ASK_QUALIFIERS.count.test(text)) };
}
