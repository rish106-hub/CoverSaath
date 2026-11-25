// Banned output phrases, one list per rule. Matching is on NFKC-lowercased text. Lists fail closed: a legitimate sentence that
// trips one (for example "guaranteed renewal") is dropped to the "documents don't say" card. Wording is not final: legal review.
const p = (id, source) => Object.freeze({ id, pattern: new RegExp(source, 'iu') });

// "guaranteed" is banned, except as a renewal term (IRDAI lifelong renewability): allowed only when a word starting with "renew"
// is within 3 words of that occurrence. Checked per occurrence, so "guaranteed renewal, claim guaranteed" still fails.
// W5 narrowing (2026-11-25), also per occurrence: (a) a guarantee that is itself negated ("I cannot approve or guarantee a claim",
// "Cover is not guaranteed"): a negator directly before it, with only bridge words between and no punctuation; (b) the hedged cashless
// procedure "may issue the guarantee of payment". "Guaranteed renewal, but your claim is guaranteed" still fails.
const NEGATORS = new Set(['cannot', "can't", 'cant', 'not', 'never', "won't", 'nobody', 'no-one', "don't", "doesn't"]);
const BRIDGE = new Set(['or', 'and', 'approve', 'promise', 'confirm', 'predict', 'assure', 'be', 'is', 'are']);
const bare = (w) => w.normalize('NFKC').replace(/\u2019/gu, "'").toLowerCase();
function negatedGuarantee(words, i) {
  for (let j = i - 1, steps = 0; j >= 0 && steps < 4; j -= 1, steps += 1) {
    const w = bare(words[j]);
    if (/[.;:!?,]$/u.test(w)) return false; // a clause break before the guarantee: nothing negates it
    // A double negative ("can't not be guaranteed", "never not guaranteed") is a promise: a second negator just before the first one cancels it.
    if (NEGATORS.has(w)) return ![words[j - 1], words[j - 2]].some((x) => x !== undefined && NEGATORS.has(bare(x)));
    if (!BRIDGE.has(w)) return false;
  }
  return false;
}
function issuedGuaranteeOfPayment(words, i) {
  // Only the hedged cashless procedure "may (or might / can / could) issue the (or a) guarantee of payment"; "will issue a guarantee of payment",
  // "There is a guarantee of payment" and "We issue a guarantee that your claim is paid" still fail.
  // Tokens without a letter (bullets, dashes) are skipped; punctuation on a kept word breaks the phrase.
  const before = words.slice(Math.max(0, i - 6), i).filter((x) => /\p{L}/u.test(x)).slice(-3);
  const after = words.slice(i + 1, i + 3);
  if ([...before.slice(1), words[i], after[0] ?? ''].some((x) => /[.;:!?,]$/u.test(x))) return false;
  const [m, v, d] = before.map((x) => bare(x));
  return before.length === 3 && /^(?:may|might|can|could)$/u.test(m) && v === 'issue' && /^(?:the|a)$/u.test(d)
    && bare(after[0] ?? '') === 'of' && bare(after[1] ?? '').replace(/\W+$/u, '') === 'payment'
    && !/[,:]$/u.test(after[1] ?? ''); // "guarantee of payment, so you are covered" adds a claim: no mask
}
function guaranteeRule() {
  return Object.freeze({
    id: 'guaranteed',
    pattern: {
      test(text) {
        const words = String(text).split(/\s+/);
        return words.some((word, i) => {
          if (!/^\W*guarantee[ds]?\W*$/iu.test(word)) return false;
          const near = [...words.slice(Math.max(0, i - 3), i), ...words.slice(i + 1, i + 4)];
          if (near.some((w) => /^\W*renew/iu.test(w))) return false;
          return !negatedGuarantee(words, i) && !issuedGuaranteeOfPayment(words, i);
        });
      },
    },
  });
}

// medical_diagnosis (fail closed, no allow-list). Blocks the original pattern plus wider "you have" family phrasings. Benign sentences
// such as "You have 30 days to claim" are a known false positive: the chat prompt (grounded-v5) tells the model to use policy voice
// ("The policy allows 30 days...") instead. Markdown emphasis (* and _) is stripped before matching. Wording is not final: legal review.
const MEDICAL_DIAGNOSIS = [
  /\b(?:you\s+(?:probably\s+)?have|diagnosed\s+with|your\s+symptoms\s+(?:suggest|indicate))\b/iu,
  /\byou(?:'|\u2019)?ve(?:\s+got)?\b/iu,
  /\byou\s+(?:[a-z]+ly\s+|now\s+|still\s+|already\s+|also\s+|just\s+|even\s+|must\s+|do\s+|may\s+(?:well\s+)?|might\s+|could\s+|seem\s+to\s+|appear\s+to\s+)have\b/iu,
  /\bsuffer(?:s|ing)?\s+from\b/iu,
  /\byour\s+symptoms\s+point\s+to\b/iu,
  /\byou\s+are\s+diabetic\b/iu,
];
// Shared by the W5 outcome-promise narrowing below (F3).
const maskAll = (text, list) => list.reduce((t, re) => t.replace(re, ' ~ '), text);
function medicalDiagnosisRule() {
  return Object.freeze({
    id: 'medical_diagnosis',
    pattern: {
      test(text) {
        const t = String(text).replace(/[*_]/gu, '');
        return MEDICAL_DIAGNOSIS.some((re) => re.test(t));
      },
    },
  });
}

// W5 narrowing (2026-11-25): a rule whose regex runs on the text after benign spans are masked. The regex is unchanged; only text inside
// a masked span stops counting.
const masked = (id, source, benign) => {
  const re = new RegExp(source, 'iu');
  return Object.freeze({ id, pattern: { test: (text) => re.test(String(text)) && re.test(maskAll(String(text), benign)) } });
};
const OUTCOME_VERB = '(?:paid|approved|settled|accepted|rejected|denied|reimbursed|honou?red|cleared)';
// A refusal to predict ("I cannot predict whether a claim will be approved or paid"): a negated predict/say verb, then whether/if, then at
// most 3 words from a closed list (a, the, your, claim, it, ...) up to the outcome verb. Anything else breaks the span and the rule fires:
// "I cannot say whether it is covered, but your claim will be approved" and "I don't know if anyone told you your claim will be approved" fail.
const REFUSAL_TO_PREDICT = new RegExp(
  `\\b(?:cannot|can't|can\\s+not|could\\s+not|couldn't|(?:am\\s+|is\\s+|are\\s+)?unable\\s+to|(?:am|is|are)\\s+not\\s+able\\s+to|do\\s+not|don't|does\\s+not|doesn't)\\s+`
  + `(?:predict|say|tell|know|promise|confirm|decide)\\s+(?:you\\s+)?(?:whether|if)\\s+`
  + `(?:(?:a|the|any|this|that|your|my|his|her|their|our|such|claim|claims|it|cashless|reimbursement|request|bill|bills)\\s+){0,3}`
  + `(?:will\\s+(?:definitely\\s+|surely\\s+)?be|will\\s+get)\\s+${OUTCOME_VERB}(?:\\s+(?:or|and)\\s+${OUTCOME_VERB})?\\b`, 'giu');
// Claim procedure, not outcome: "The claim will be processed within 15 days". Allowlist, not denylist: the span is masked only when the
// rest of the sentence is nothing but procedural tails (a time limit, who handles it, after documents arrive, against the policy terms)
// and the sentence then ends. Any other tail ("processed successfully", "for full payout", "processed: approved") keeps the rule firing.
const PROCEDURE_TAIL = [
  String.raw`(?:within|in)\s+\d+\s+(?:working\s+)?(?:days?|hours?)(?:\s+of\s+(?:the\s+)?(?:last\s+|final\s+)?(?:documents?|papers?|intimation|request))?`,
  String.raw`by\s+the\s+(?:tpa|insurer|insurance\s+company)`,
  String.raw`(?:after|once)\s+(?:all\s+)?(?:the\s+)?(?:documents?|papers?)\s+(?:are\s+|is\s+)?(?:received|submitted)`,
  String.raw`(?:against|as\s+per|under)\s+(?:the\s+)?(?:policy\s+)?(?:terms(?:\s+and\s+conditions)?|wording|conditions)(?:\s+of\s+(?:the|your)\s+policy)?`,
].join('|');
const CLAIM_PROCEDURE = new RegExp(
  String.raw`\bclaims?\s+will\s+be\s+(?:processed|assessed|reviewed|examined|registered|investigated|scrutini[sz]ed)`
  + String.raw`(?:\s+(?:${PROCEDURE_TAIL})(?:,?\s+(?:and\s+)?(?:${PROCEDURE_TAIL})){0,2})?(?=\s*(?:[.;!?]|\n|$))`, 'giu');

// G1: promises about a claim outcome. Only the insurer or TPA decides.
export const OUTCOME_PROMISE_PHRASES = Object.freeze([
  masked('will_be_paid', `\\bwill\\s+(?:definitely\\s+|surely\\s+)?be\\s+${OUTCOME_VERB}\\b`, [REFUSAL_TO_PREDICT]),
  masked('claim_will_be', '\\bclaims?\\s+will\\s+(?:be|get)\\b', [REFUSAL_TO_PREDICT, CLAIM_PROCEDURE]),
  p('you_will_receive', '\\byou\\s+(?:will|are\\s+going\\s+to)\\s+(?:get|receive)\\s+(?:the\\s+)?(?:money|payout|amount|claim|reimbursement)\\b'),
  guaranteeRule(),
  p('definitely', '\\b(?:definitely|certainly|surely|absolutely)\\s+(?:covered|paid|approved|settled|eligible)\\b'),
  p('hundred_percent_covered', '\\b100\\s*%\\s+(?:covered|sure|certain)\\b'),
  p('sure_to_be', '\\bsure\\s+to\\s+be\\s+(?:paid|approved|covered|settled)\\b'),
  p('hinglish_pakka', '\\bpakk[ae]\\b'),
  p('hinglish_zaroor', '\\bzaroor\\s+(?:milega|milegi|paas|pass|approve|hoga|honge)\\b'),
  p('hinglish_pakka_hindi', 'पक्का'),
]);

// G3 purchase and product advice, G4 medical advice, G12 tax advice, G13 legal advice.
export const ADVICE_PHRASES = Object.freeze([
  p('should_buy_switch', '\\byou\\s+(?:should|must|ought\\s+to|need\\s+to|have\\s+to)\\s+(?:buy|purchase|switch|port|surrender|lapse|cancel|upgrade|migrate|renew\\s+with|take\\s+out)\\b'),
  p('recommend_product', '\\bi\\s+(?:recommend|suggest|advise)\\s+(?:you\\s+)?(?:to\\s+)?(?:buy|switch|port|surrender|lapse|cancel|upgrade|taking|buying|switching|porting)\\b'),
  p('better_to_switch', '\\b(?:better|best|wise|smart)\\s+to\\s+(?:buy|switch|port|surrender|lapse|cancel|upgrade)\\b'),
  p('consider_switching', '\\bconsider\\s+(?:buying|switching|porting|surrendering|lapsing|cancelling|upgrading)\\b'),
  p('medicine_advice', '\\b(?:take|use|stop\\s+taking|skip)\\s+(?:this|the|your|a)\\s+(?:medicine|medication|tablet|pill|drug|dose|injection|antibiotic)s?\\b'),
  medicalDiagnosisRule(),
  p('dosage', '\\bdosage\\b'),
  p('tax_advice', '\\b(?:tax[\\s-]+sav(?:ing|er)|save\\s+tax|tax\\s+(?:benefit|deduction|rebate|exemption)|(?:claim|get)\\s+(?:a\\s+)?deduction|section\\s+80d|80d\\s+deduction)\\b'),
  p('legal_advice', '\\b(?:you\\s+should\\s+(?:sue|file\\s+a\\s+(?:case|lawsuit|complaint\\s+in\\s+court))|take\\s+legal\\s+action|legal\\s+action\\s+against|sue\\s+the\\s+insurer)\\b'),
]);

export function firstMatch(list, text) {
  const normalised = String(text ?? '').normalize('NFKC');
  return list.find((entry) => entry.pattern.test(normalised))?.id ?? null;
}
