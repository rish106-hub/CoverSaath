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
  // Master Circular portability clause (port to another insurer).
  [/\bswitch\s+(?:insurer|company|insurance)\b|\bchange\s+(?:my\s+)?insurer\b/i, 'port portability'],
  // Master Circular migration clause (move to another plan of the same insurer).
  [/\bswitch\s+(?:plan|product)\b|\bchange\s+(?:my\s+)?plan\b/i, 'migration migrate'],
]);

/** Extra query words for a question, or an empty string. The question's own terms are the caller's to keep. */
export function expandLay(question) {
  const text = String(question ?? '');
  return LAY_TO_POLICY.filter(([pattern]) => pattern.test(text)).map(([, words]) => words).join(' ');
}
