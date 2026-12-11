// Lay wording -> IRDAI standard-wording terms, used only to widen the query that ranks insurer pack lines (never to change what is shown).
// Why it exists: policy holders say "initial waiting period" or "cost sharing"; the insurer's printed wording says "within 30 days from the first policy
// commencement date" or "co-payment". A ranked search on the question's own words misses those lines on every plan, so the question is expanded
// with the standard term.
// Rule for adding an entry: the trigger itself must be an IRDAI term or textbook synonym of one, and the added words must appear in IRDAI standard
// text (Master Circular on Health Insurance Business 2024: Standard Definitions, standard exclusions Code-Excl01..18, portability and migration
// clauses). Never a plan name, product feature name or insurer-specific benefit name. Entries written to fix one seen question ("fitted") are
// deliberately not shipped: they would not be evidence of generalisation. Pure; no I/O.
export const LAY_TO_POLICY = Object.freeze([
  // Code-Excl03: "expenses related to the treatment of any illness within 30 days from the first policy commencement date".
  [/\binitial\s+waiting\b|\bfirst\s+30\s+days\b|\b30[-\s]?day\s+waiting\b/i, 'commencement illness excluded'],
  // Code-Excl02: "Expenses related to the treatment of the listed Conditions, surgeries/treatments, ... specified disease/procedure waiting period".
  [/\bspecific\s+(?:disease|illness|procedure)s?\b|\bspecified\s+(?:disease|illness|procedure)s?\b/i, 'specified listed'],
  // Standard Definitions: "Co-payment" and "Deductible" are the IRDAI terms for the part of a claim the insured bears.
  [/\bcost[-\s]?shar\w*|\bout\s+of\s+pocket\b/i, 'copayment deductible'],
  // T3.10 (D): the same IRDAI Co-payment definition ("the policyholder/insured will bear a specified percentage of the admissible claims amount") in
  // the other lay orders: "share the cost", "pay/bear a part (portion, share, percentage) of the claim/bill".
  [/\bshar\w*\s+(?:the\s+|a\s+)?costs?\b|\b(?:pay|bear)\w*\s+(?:a\s+|any\s+)?(?:part|portion|share|percentage)\s+of\s+(?:the\s+|my\s+|a\s+|each\s+)?(?:claims?|bills?)\b/i, 'copayment deductible bear'],
  // R28-2: IRDAI standard in-patient wording "Room, boarding and nursing expenses": a room rent question also asks about the room, boarding and nursing line.
  [/\broom\s*rent\b|\broom\s+(?:charges?|tariff|categor(?:y|ies)|type)\b|\b(?:what|which)\s+(?:type\s+of\s+|kind\s+of\s+)?rooms?\b/i, 'roomrent boarding nursing'],
  // Master Circular portability clause (port to another insurer).
  [/\bswitch\s+(?:insurer|company|insurance)\b|\bchange\s+(?:my\s+)?insurer\b/i, 'port portability'],
  // Master Circular migration clause (move to another plan of the same insurer).
  [/\bswitch\s+(?:plan|product)\b|\bchange\s+(?:my\s+)?plan\b/i, 'migration migrate'],
  // IRDAI Standard Definition "Pre-existing Disease": a condition the person had before the policy was taken. The question must name a condition,
  // so "Do I have to pay before the policy starts?" or "I already have another policy" gains nothing.
  [/^(?=[^]*\b(?:diseases?|illness(?:es)?|conditions?|diabetes|sugar|bp|blood\s+pressure|asthma|thyroid|cancer|heart)\b)(?:[^]*\b(?:had|have|having|existing|diagnosed)\b[^.?!]{0,40}\bbefore\s+(?:buying|taking|purchas\w*|i\s+(?:bought|took|joined)|the\s+policy|joining)\b|[^]*\balready\s+(?:had|suffer\w*|diagnosed)\b)/i, 'pre-existing disease'],
  // IRDAI Standard Definition "Free Look Period" (the cooling-off period to return the policy).
  [/\bcooling[-\s]?off\b|\b(?:return|send)\s+(?:the\s+|my\s+)?policy\s+back\b|\breturn\s+the\s+policy\b/i, 'free look'],
  // IRDAI Standard Definition "Grace Period" (premium paid after the due date to renew without a break).
  [/\b(?:missed|forgot|late)\b[^.?!]{0,30}\b(?:due\s+date|pay\w*\s+(?:the\s+)?premium|premium)\b|\bafter\s+the\s+due\s+date\b/i, 'grace period'],
  // IRDAI standard exclusion Code-Excl15 (refractive error): spectacles and contact lenses.
  [/\b(?:eye\s*)?glasses\b|\bcontact\s+lens\w*/i, 'spectacles contact lenses'],
  // IRDAI Standard Definition "Day Care Treatment" (procedures under 24 hours, such as chemotherapy and dialysis).
  [/\bchemo\w*|\bdialysis\b|\bradiotherap\w*/i, 'day care treatment'],
  // IRDAI standard exclusion Code-Excl17 (sterility and infertility, which names contraception).
  [/\bcontracepti\w*|\bbirth\s+control\b/i, 'contraception sterility'],
  // IRDAI Standard Definition "Cashless facility" (the insurer pays the network provider directly).
  [/\b(?:settle|pay)\w*\s+(?:directly\s+)?with\s+the\s+hospital\b|\bwithout\s+pay\w*\s+(?:upfront|first)\b|\bpay\s+upfront\b/i, 'cashless pre-authorization network provider'],
  // Master Circular cancellation clause (refund of premium on cancellation). "Money back" alone is a reimbursement question, so it needs a stop or cancel word.
  [/\bmoney\s+back\b[^.?!]{0,40}\b(?:stop\w*|cancel\w*|quit\w*|surrender\w*)\b|\b(?:stop\w*|cancel\w*)\b[^.?!]{0,40}\bmoney\s+back\b|\bstop\s+the\s+policy\b/i, 'cancellation refund premium'],
  // Master Circular General Terms "Multiple Policies": with more than one policy the insured may choose the policy for settlement and claim the
  // balance under the other. "Claim" and "policy" are ranking stopwords, so without this a both-policies question matches neither clause.
  [/\b(?:both|two|2|multiple|several)\s+(?:health\s+|insurance\s+)?polic(?:y|ies)\b|\bmore\s+than\s+one\s+(?:health\s+|insurance\s+)?polic(?:y|ies)\b|\banother\s+(?:health\s+|insurance\s+)?policy\b(?!\s+year)/i, 'multiple policies settlement choose balance'],
]);

// R29-2: IRDAI Standard Definition "Co-payment" ("the policyholder/insured will bear a specified percentage of the admissible claims amount"), read on
// the insurer's side. Wording often prints the rule only as that sentence ("Availing treatment in Zone I will have to bear 10% of each and every
// claim", "shall bear 10% of the admissible claim amount"), with no co-payment word, so a co-payment question never ranked it. A window that prints
// "bear" followed by a percentage (a number with %, or "specified percentage") is read as co-payment text. Only that shape: the proportionate
// deduction ratio ("... the eligible rent bears to the rent actually charged", "shall bear a rateable proportion of ..."), "bear such meaning",
// "bear the cost of ..." and "bear an amount equal to the Deductible" are not. WHY not a question-side 'bear admissible' entry (R28-2, dropped):
// "bear" and "admissible" are both printed in the proportionate deduction clause, which then outranked the person's own "Co-payment: nil.".
export const COPAY_SHARE_WORDING = /\bbears?\s+(?:a\s+)?(?:co-?pay(?:ment)?\s+of\s+)?(?:\d{1,3}(?:\.\d{1,2})?\s*%|speci\S{0,3}ed\s+percentage)/i;

/** Extra query words for a question, or an empty string. The question's own terms are the caller's to keep. */
export function expandLay(question) {
  const text = String(question ?? '');
  return LAY_TO_POLICY.filter(([pattern]) => pattern.test(text)).map(([, words]) => words).join(' ');
}
