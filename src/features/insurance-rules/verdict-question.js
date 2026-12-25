// Is this message a coverage yes/no question?. Pure and closed: fixed word lists, no model. The chat service adds a code-owned verdict lead
// ("Yes." / "No." / "Depends - check with your insurer.") only to a question this rule accepts. When the shape is unclear there is no lead: no lead is
// better than a wrong lead. Value questions ("What is my sum insured?"), limitation questions ("Is there a co-payment?") and "excluded" inversions are not shaped.
// The question is judged by its LAST sentence, because a story comes first and the ask comes last ("My father is 62 ... will the claim be paid?").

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

// #844 T5b: "Which of my policies covers maternity?" or "Compare maternity cover between my policies." asks every held policy the same yes/no, so a
// two-policy turn answers it with one code verdict line per policy. Closed and anchored like isVerdictQuestion: a which/kaunsi word followed by a policy
// noun, or an ask that opens with "compare", plus a cover verb, judged on the last sentence. WHY the veto words: a ranking (best, better, longer), a choice
// (should, use, first), an insurer pick or a value ask (how, what, kitna, kab) is not a per-policy yes/no, and the waiting and limit words keep their own path.
// WHY the negation words (not, n't, nahi, without): "Which policy doesn't cover maternity?" inverts the ask, so a per-policy "No." would read backwards.
const PER_POLICY_WHICH = /\b(?:which|kaunsi|konsi|kaun\s+si|kis)\s+(?:(?:of|one\s+of)\s+(?:my|our|the|these)\s+)?(?:(?:two|2|both)\s+)?(?:policy|policies|plan|plans|one)\b/i;
const PER_POLICY_COMPARE = /^compare\b/i;
const PER_POLICY_COVER = /\bcover(?:s|ed|age)?\b|\bpa(?:y|ys)\s+for\b/i;
const PER_POLICY_VETO = /\b(?:best|better|worse|cheaper|cheapest|shorter|longer|more|less|higher|lower|most|least|should|recommend|buy|switch|choose|pick|use|first|than|insurer|insurers|company|premium|how|what|kitn[aie]|kab|not|never|no|nahi|nahin|na|without|except)\b|n['\u2019]t\b/i;
export const isPerPolicyCoverQuestion = question => {
  const ask = lastAsk(question);
  return (PER_POLICY_WHICH.test(ask) || PER_POLICY_COMPARE.test(ask)) && PER_POLICY_COVER.test(ask) && !PER_POLICY_VETO.test(ask) && !INVERT.test(ask) && !LIMIT.test(ask);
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
