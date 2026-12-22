// DRAFT, FOR LEGAL REVIEW
// Wording for the policy verdict engine (TPR S3, W5): turns a decide() answer or a combineHoldings() card into short plain English.
// It exists so that the wording of an answer is closed and checkable: every sentence is a fixed template, every number is printed
// from the engine's own `values`, and a template that cannot be filled falls back to a neutral "It depends." line instead of guessing.
// Pure: no model call, no I/O, no clock, never throws, never mutates its input. All wording here is draft and needs legal review.

export const WORDING_DRAFT_NOTE = 'DRAFT, FOR LEGAL REVIEW';

const deepFreeze = node => {
  if (node !== null && typeof node === 'object' && !Object.isFrozen(node)) {
    Object.freeze(node);
    for (const child of Object.values(node)) deepFreeze(child);
  }
  return node;
};

// Closed labels, lower case. Written without digits so that the number check on lead and why stays strict.
const TERM_LABEL = deepFreeze({
  'cover.inpatient': 'in-patient hospital treatment', 'cover.daycare': 'day-care treatment', 'cover.maternity': 'maternity',
  'cover.newborn': 'newborn baby cover', 'cover.ayush': 'AYUSH treatment', 'cover.opd': 'outpatient treatment',
  'cover.organ_donor': 'organ donor costs', 'cover.ambulance': 'ambulance', 'cover.domiciliary': 'treatment at home',
  'cover.modern_treatment': 'modern treatment', 'cover.mental_illness': 'mental illness treatment', 'cover.pre_hosp': 'costs before admission',
  'cover.post_hosp': 'costs after discharge', 'cover.health_checkup': 'health check-up', 'cover.restoration': 'restoration of the sum insured',
  'cover.bonus': 'the no-claim bonus',
  'excl.04': 'investigation-only admission', 'excl.05': 'rest cure and rehabilitation', 'excl.06': 'obesity treatment',
  'excl.07': 'change-of-gender treatment', 'excl.08': 'cosmetic surgery', 'excl.09': 'hazardous sports injury',
  'excl.10': 'standard exclusion ten', 'excl.11': 'standard exclusion eleven', 'excl.12': 'standard exclusion twelve',
  'excl.13': 'standard exclusion thirteen', 'excl.14': 'standard exclusion fourteen', 'excl.15': 'refractive error correction',
  'excl.16': 'unproven treatment', 'excl.17': 'infertility treatment', 'excl.18': 'maternity expenses', 'excl.other.war': 'war-related treatment',
  'excl.other.nuclear': 'nuclear-related treatment', 'excl.other.self_inflicted': 'self-inflicted injury', 'excl.other.dental': 'dental treatment',
  'excl.other.congenital': 'congenital conditions', 'excl.other.consumables': 'non-medical items',
  'wait.ped': 'pre-existing diseases', 'wait.specific': 'the listed diseases', 'wait.initial': 'new illnesses in the first days',
  'wait.maternity': 'maternity', 'wait.specific.cataract': 'cataract', 'wait.specific.hernia': 'hernia',
  'wait.specific.joint_replacement': 'joint replacement', 'wait.specific.hysterectomy': 'hysterectomy', 'wait.specific.piles': 'piles',
  'wait.specific.tonsil': 'tonsil surgery',
  'limit.room_rent': 'room rent', 'limit.icu': 'ICU charges', 'sublimit.cardiac': 'heart treatment', 'sublimit.joint_replacement': 'joint replacement',
  'sublimit.orthopaedic': 'bone and joint treatment', 'sublimit.cancer': 'cancer treatment', 'sublimit.renal': 'kidney treatment',
  'sublimit.ophthalmic': 'eye treatment', 'sublimit.digestive': 'digestive treatment', 'sublimit.neurology': 'nerve and brain treatment',
  'share.copay': 'co-payment', 'share.copay_age': 'age-based co-payment', 'share.copay_zone': 'zone co-payment', 'share.deductible': 'the deductible',
  'share.voluntary_copay': 'voluntary co-payment',
  'admin.free_look': 'the free-look period', 'admin.grace': 'the grace period', 'admin.claim_intimation': 'the claim notice window',
  'admin.cashless': 'cashless claims', 'admin.reimbursement_window': 'the reimbursement filing window', 'admin.portability': 'portability',
  'admin.moratorium': 'the moratorium period', 'admin.nominee': 'nominee',
});

const LIMIT_NEEDS_WORDS = deepFreeze({
  limit_needs_plan_variant: 'plan variant', limit_needs_si_band: 'sum insured', limit_needs_age_band: 'age', limit_needs_zone: 'zone',
  limit_needs_member_type: 'member type', limit_needs_addon_required: 'add-on', limit_needs_condition: 'policy details',
});
const SHARE_MAY_KEYS = ['share.copay_age', 'share.copay_zone'];
const NEGATION_DETAILS = ['negation_signal_missing', 'negation_question', 'negation_item_text'];
const GENERIC = 'I need to check this one another way.';
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const asText = value => (typeof value === 'string' ? value : null);
const PER_WORDS = { day: ' a day', claim: ' per claim', year: ' a year', policy: ' per policy' };

// ---- formatters (each returns its printed token, or null when the value cannot be printed) --------------------------------

function amountToken(paise) {
  if (!Number.isSafeInteger(paise) || paise < 0) return null;
  const rupees = String(Math.floor(paise / 100));
  const rest = rupees.length > 3 ? `${rupees.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${rupees.slice(-3)}` : rupees;
  const part = paise % 100;
  return `INR ${rest}${part === 0 ? '' : `.${String(part).padStart(2, '0')}`}`;
}
const percentToken = bp => (typeof bp === 'number' && Number.isFinite(bp) && bp >= 0 ? `${Number((bp / 100).toFixed(2))}%` : null);
const countToken = (n, unit) => (Number.isSafeInteger(n) && n >= 0 ? `${n} ${unit}` : null);
function dateToken(iso) {
  const match = typeof iso === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso) : null;
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) return null;
  return `${Number(match[3])} ${MONTH_NAMES[Number(match[2]) - 1]} ${Number(match[1])}`;
}

function valueToken(value) {
  if (!isObject(value)) return null;
  const { kind, n } = value;
  if (kind === 'amount') return amountToken(n);
  if (typeof kind === 'string' && kind.startsWith('percent')) return percentToken(n);
  if (kind === 'days') return countToken(n, 'days');
  if (kind === 'months') return countToken(n, 'months');
  if (kind === 'count') return Number.isSafeInteger(n) && n >= 0 ? String(n) : null;
  if (kind === 'date') return dateToken(value.iso);
  return null;
}

// ---- one answer as a view -------------------------------------------------------------------------------------------------

function viewOf(result) {
  const values = Array.isArray(result.values) ? result.values.filter(isObject) : [];
  const terms = Array.isArray(result.terms) ? result.terms.filter(isObject) : [];
  const termKeys = Array.isArray(result.termKeys) ? result.termKeys.filter(key => typeof key === 'string') : [];
  const verdict = asText(result.verdict);
  const shown = (verdict === 'depends' ? terms.find(term => term.verdict === 'depends') : terms[0])?.termKey;
  return {
    verdict, reason: asText(result.reason), detail: asText(result.detail), values, shareClear: result.shareClear,
    key: typeof shown === 'string' ? shown : (termKeys[0] ?? null), citations: Array.isArray(result.citations) ? result.citations : [],
  };
}

function leadOf(verdict) {
  if (verdict === 'yes') return 'Yes.';
  if (verdict === 'no') return 'No.';
  if (verdict === 'stated') return '';
  return 'It depends.';
}

function whyOf(view) {
  const tokens = [];
  const fail = () => null;
  const label = (start = false) => {
    const word = typeof view.key === 'string' && Object.hasOwn(TERM_LABEL, view.key) ? TERM_LABEL[view.key] : null;
    if (word === null) return null;
    return start ? word.charAt(0).toUpperCase() + word.slice(1) : word;
  };
  const pick = (...tests) => { for (const test of tests) { const found = view.values.find(test); if (found) return found; } return null; };
  const token = value => { const printed = valueToken(value); if (printed !== null) tokens.push(printed); return printed; };
  const done = why => ({ why, numbers: tokens });
  const needsTerm = (build, start = false) => { const term = label(start); return term === null ? fail() : build(term); };
  const waitValue = () => pick(v => v.role === 'wait', v => v.role === 'value' && (v.kind === 'days' || v.kind === 'months'));
  const percentShare = () => pick(v => v.role === 'share' && typeof v.kind === 'string' && v.kind.startsWith('percent'), v => v.role === 'value' && v.kind === 'percent_of_claim');
  const amountShare = () => pick(v => v.role === 'share' && v.kind === 'amount', v => v.role === 'value' && v.kind === 'amount');
  const limit = () => pick(v => v.role === 'limit', v => v.role === 'value' && (v.kind === 'amount' || v.kind === 'percent_of_si'));
  const mayKey = value => SHARE_MAY_KEYS.includes(view.key) || (isObject(value) && SHARE_MAY_KEYS.includes(value.termKey));
  const limitText = () => {
    const found = limit();
    const printed = found ? token(found) : null;
    return printed === null ? null : `${printed}${PER_WORDS[found.per] ?? ''}`;
  };
  const shareLine = () => {
    if (view.shareClear !== false) return '';
    const pct = percentShare();
    const printed = pct ? token(pct) : null;
    if (printed === null) return ' You may also pay part of each claim yourself.';
    return pct.confirmed === true && !mayKey(pct) ? ` You also pay ${printed} of each claim.` : ` You may also pay up to ${printed} of each claim.`;
  };

  const { reason, detail } = view;
  if (['form_invalid', 'ask_not_handled', 'bad_today', 'record_incomplete', 'ask_term_mismatch'].includes(reason)) return done(GENERIC);
  if (reason === 'member_not_on_holding') return done("I could not find that person on this policy's member list.");
  if (reason === 'member_ambiguous') return done('More than one person on this policy matches, so tell me who you mean.');
  if (reason === 'no_holding' || reason === 'holding_missing') return done('I could not read every policy for this question.');
  if (reason === 'mixed_terms') return done('Your question touches more than one part of the policy, and they point different ways.');
  if (reason === 'member_excluded') return done('Your schedule lists this as excluded for this member.');
  if (reason === 'ped_listed') return done('A pre-existing condition may be listed on this policy, and it can have its own waiting period.');
  if (reason === 'guarded' && NEGATION_DETAILS.includes(detail)) return done('Your question asks about an exception or a "not", so I can\'t give a plain yes or no here.');

  const body = (() => {
    switch (reason) {
      case 'conflict': return needsTerm(term => `We read different values for ${term}, so this needs checking with the insurer.`);
      case 'guarded': return needsTerm(term => `The wording for ${term} has a condition or exception that changes the answer, so it depends on the details.`);
      case 'unverified': return needsTerm(term => `The wording for ${term} has been read but not yet checked by us.`);
      case 'excluded': return needsTerm(term => `Your policy wording excludes ${term}.`);
      case 'addon_not_bought': return needsTerm(term => `${term} is only paid with an add-on, and your schedule shows no add-ons bought.`, true);
      case 'addon_unknown': return needsTerm(term => `${term} may only be paid with an add-on, and we could not tell from your schedule if you bought it.`, true);
      case 'wait_not_read': return needsTerm(term => `${term} usually has a waiting period, and we have not confirmed yours yet.`, true);
      case 'wait_date_unknown': {
        const wait = waitValue();
        const printed = wait ? token(wait) : null;
        return printed === null
          ? 'There may be a waiting period here, and we could not confirm its length or when your cover first started.'
          : `There is a waiting period of ${printed}, and we could not confirm the date your cover first started.`;
      }
      case 'wait_running': {
        const wait = waitValue();
        const end = pick(v => v.role === 'wait_end');
        const waitPrinted = wait ? token(wait) : null;
        const endPrinted = end ? token(end) : null;
        if (waitPrinted === null || endPrinted === null) return fail();
        const source = detail === 'anchor_confirmed' ? 'the date you confirmed' : 'the date on your schedule';
        return `There is a waiting period of ${waitPrinted}; counted from ${source}, it ends on ${endPrinted}.`;
      }
      case 'wait_anchor_unconfirmed': {
        const wait = waitValue();
        const printed = wait ? token(wait) : null;
        return printed === null ? fail() : `There is a waiting period of ${printed}; it may have passed, but the start date on your schedule is not yet confirmed.`;
      }
      case 'covered_with_share': return needsTerm(term => {
        const pct = percentShare();
        const pctPrinted = pct ? token(pct) : null;
        if (pctPrinted !== null) {
          return pct.confirmed === true && !mayKey(pct)
            ? `${term} is covered, but you pay ${pctPrinted} of each claim yourself.`
            : `${term} is covered, but you may have to pay up to ${pctPrinted} of each claim yourself.`;
        }
        const amount = amountShare();
        const amountPrinted = amount && amount.confirmed === true ? token(amount) : null;
        return amountPrinted !== null
          ? `${term} is covered, but the first ${amountPrinted} of a claim is yours to pay.`
          : `${term} is covered, but you may have to pay part of each claim yourself.`;
      }, true);
      case 'category_not_item': return needsTerm(term => `${term} is covered as a category; whether this exact treatment is included is set out in your policy wording.`, true);
      case 'limit_vs_amount': return needsTerm(term => {
        const text = limitText();
        return text === null ? fail() : `${term} is covered up to ${text}, so whether your bill is paid in full depends on the amount.`;
      }, true);
      case 'covered_limit': return needsTerm(term => {
        const text = limitText();
        return text === null ? fail() : `${term} is covered up to ${text}.${shareLine()}`;
      }, true);
      case 'covered': return needsTerm(term => `${term} is covered under your policy.`, true);
      case 'not_stated': return needsTerm(term => `Your policy does not say anything we could read about ${term}.`);
      case 'no_rule': return needsTerm(term => `We could not reach a clear answer for ${term} from your policy.`);
      case 'value_stated': return valueStated();
      default:
        if (typeof reason === 'string' && Object.hasOwn(LIMIT_NEEDS_WORDS, reason)) return needsTerm(term => `The answer for ${term} changes with your ${LIMIT_NEEDS_WORDS[reason]}.`);
        return fail();
    }
  })();

  function valueStated() {
    switch (detail) {
      case 'share_percent': {
        const pct = percentShare();
        const printed = pct ? token(pct) : null;
        if (printed === null) return fail();
        return mayKey(pct) ? `You may have to pay up to ${printed} of each claim yourself.` : `You pay ${printed} of each claim yourself.`;
      }
      case 'share_amount': {
        const amount = amountShare();
        const printed = amount ? token(amount) : null;
        return printed === null ? fail() : `The first ${printed} of a claim is yours to pay.`;
      }
      case 'share_none': return view.key === 'share.deductible' ? 'No deductible is printed for your policy.' : 'No co-payment is printed for your policy.';
      case 'wait_value': return needsTerm(term => {
        const wait = waitValue();
        const printed = wait ? token(wait) : null;
        return printed === null ? fail() : `The waiting period for ${term} is ${printed}.`;
      });
      case 'wait_none': return needsTerm(term => `No waiting period is printed for ${term}.`);
      case 'limit_value': return needsTerm(term => {
        const text = limitText();
        return text === null ? fail() : `${term} is covered up to ${text}.${shareLine()}`;
      }, true);
      case 'limit_none': return needsTerm(term => `No cap is printed for ${term}.`);
      case 'admin_value': return needsTerm(term => {
        const found = pick(v => v.role === 'value');
        const printed = found ? token(found) : null;
        return printed === null ? fail() : `For ${term}, your policy prints ${printed}.`;
      });
      default: return fail();
    }
  }

  return body === null ? null : done(body);
}

function quoteOf(citations) {
  const first = citations[0];
  if (!isObject(first) || typeof first.quote !== 'string' || !Number.isSafeInteger(first.page) || first.page < 1) return null;
  return { text: first.quote, page: first.page };
}

const FALLBACK = { lead: 'It depends.', why: GENERIC };

function wording({ lead, why, quote, numbers }) {
  const quoteBlock = quote === null ? '' : `"${quote.text}" (page ${quote.page})`;
  return deepFreeze({
    lead, why, quote, text: [lead, why, quoteBlock].filter(part => part !== '').join(' '), numbers: [...numbers], draft: true,
  });
}

const fallbackWording = () => wording({ ...FALLBACK, quote: null, numbers: [] });

// FOR LEGAL REVIEW (W3e option b): a fact line, no advice words. The policy prints an exclusion in the IRDAI standard words; it never
// changes the verdict above. At most two notes are printed, in the engine's order. A note without a text code is skipped.
const MAX_STANDARD_NOTES = 2;
function standardNoteLines(result) {
  if (!Array.isArray(result.notes)) return [];
  return result.notes.filter(note => isObject(note) && typeof note.code === 'string' && note.code !== '').slice(0, MAX_STANDARD_NOTES)
    .map(note => `Your policy wording prints standard exclusion ${note.code} in the words set by IRDAI, the insurance regulator${Number.isSafeInteger(note.page) ? ` (page ${note.page})` : ''}.`);
}
const withNotes = (built, result) => {
  const lines = standardNoteLines(result);
  return lines.length === 0 ? built : { ...built, why: [built.why, ...lines].filter(part => part !== '').join(' ') };
};

function wordView(view, quote) {
  const built = whyOf(view);
  if (built === null) return null;
  return { lead: leadOf(view.verdict), why: built.why, quote, numbers: built.numbers };
}

/** Result: a decide() answer or a combineHoldings() card. Pure; never throws; no model call. */
export function wordAnswer(result) {
  try {
    if (!isObject(result) || typeof result.verdict !== 'string' || typeof result.reason !== 'string') return fallbackWording();
    if (Array.isArray(result.holdings)) {
      const lines = result.holdings.filter(isObject);
      if (result.reason === 'multi_holding') {
        const parts = [];
        const numbers = [];
        for (const line of lines) {
          const lineView = viewOf(line);
          const built = whyOf(lineView);
          const lead = built === null ? FALLBACK.lead : leadOf(lineView.verdict);
          const why = built === null ? FALLBACK.why : built.why;
          if (built !== null) numbers.push(...built.numbers);
          const index = Number.isSafeInteger(line.index) ? line.index : 0;
          parts.push(`Policy ${index + 1}: ${[lead, why].filter(part => part !== '').join(' ')}`);
        }
        return wording({ lead: '', why: ['You have more than one policy; here is what each one says.', ...parts].join(' '), quote: null, numbers });
      }
      if (lines.length === 1) {
        const view = { ...viewOf(lines[0]), verdict: result.verdict, reason: result.reason };
        const built = wordView(view, quoteOf(view.citations));
        return built === null ? fallbackWording() : wording(withNotes(built, result));
      }
    }
    const view = viewOf(result);
    const built = wordView(view, quoteOf(view.citations));
    return built === null ? fallbackWording() : wording(withNotes(built, result));
  } catch {
    return fallbackWording();
  }
}
