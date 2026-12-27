// "Depends" contact card (design: dep-contact). Pure: no model, DB or network.
// When a chat answer's final verdict is `depends` ("Depends - check with your insurer."), the card may show the insurer's public helpline and
// e-mail (show_contact actions that reference a trusted contact by id) and, on the e-mail action, a ready e-mail draft the person can send from
// their own mail app or copy. Code builds every word of the draft: the model never writes any of it.
// What the draft may hold: fixed copy, the person's own question as typed, the page (and printed exclusion code) of the sources the card already
// cites, and the plan name the owner confirmed. It never holds a UIN (chat never shows one: REGISTRY_ID_ANSWER), a policy number, a person's name,
// a member, a date, an amount or any other schedule value: those stay placeholders the person fills in. It never holds a contact value: the To
// address rides separately on action.contact.
// The card goes on a Depends answer: final verdict `depends` or `partly_covered`, both shown with the same Depends lead.
import { ANSWER_CARD_LIMITS, ANSWER_CARD_VERDICT_LEADS, EMAIL_DRAFT_LIMITS, SHOW_CONTACT_LABELS, validateAnswerCardShape } from '../../contracts/answer-card.js';
import { isValidContact, pickInsurerContact } from './insurer-contact.js';

// FOR LEGAL REVIEW: every user-visible string of the e-mail draft. Plain words; no promise, no advice, no claim outcome.
export const DEPENDS_EMAIL_COPY = Object.freeze({
  subjectGeneric: 'Question about my health insurance policy',
  greeting: 'Dear Customer Care team,',
  intro: 'I have a question about my health insurance policy:',
  questionPlaceholder: '[Your question]',
  citeIntro: 'Where I read about this in my policy:',
  citeWording: 'Policy wording',
  citeOwn: 'My policy document',
  ask: 'Please reply with a clear yes or no, and name the clause or page of my policy that your answer rests on.',
  policyNumberLine: 'Policy number: [Your policy number]',
  signOff: 'Thank you,',
  namePlaceholder: '[Your name]',
});

const PURPOSES = new Set(['claims', 'service']);
// The verdicts whose lead is "Depends - check with your insurer." (ANSWER_CARD_VERDICT_LEADS).
export const DEPENDS_CARD_VERDICTS = Object.freeze(['depends', 'partly_covered']);
const EXCLUSION_CODE = /\bexcl\s?(\d{1,2})\b/i;
const MAX_CITES = 2;
const PLAN_NAME_MAX = 80;
const squash = text => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();

function draftPlanName(value, unsafe) {
  if (typeof value !== 'string') return null;
  const name = squash(value);
  // A plan name is a product name: no brackets or angle brackets (they would break the subject shape), no contact value, no identifier.
  if (name.length === 0 || name.length > PLAN_NAME_MAX || /[<>()[\]{}]/.test(name) || unsafe(name)) return null;
  return name;
}

/** Subject: "Question about my <plan name> policy", or the generic subject when the plan name is not known or not safe. Never a UIN. FOR LEGAL REVIEW. */
export function draftSubject({ planName = null, unsafe = () => false } = {}) {
  const name = draftPlanName(planName, unsafe);
  // Some stored plan names already read "my <plan>"; the template adds its own "my", so one leading "my " is dropped to avoid "about my my ...".
  const bareName = name ? name.replace(/^my\s+/iu, '').trim() : '';
  return bareName ? `Question about my ${bareName} policy` : DEPENDS_EMAIL_COPY.subjectGeneric;
}

/**
 * Page references of the sources the released card cites: the tier word and the page, plus a printed exclusion code ("Excl18") read from an
 * insurer-wording quote. Never the quote itself: an own-document quote can hold a schedule value (sum insured, a member, a date).
 */
export function draftCites(sources = []) {
  const out = [];
  const seen = new Set();
  for (const source of Array.isArray(sources) ? sources : []) {
    if (out.length >= MAX_CITES) break;
    if (!Number.isInteger(source?.page) || source.page < 1) continue;
    const word = source.tier === 'ida_wording' ? DEPENDS_EMAIL_COPY.citeWording : source.tier === 'own_pdf' ? DEPENDS_EMAIL_COPY.citeOwn : null;
    if (!word) continue;
    const code = source.tier === 'ida_wording' ? EXCLUSION_CODE.exec(String(source.quote ?? ''))?.[1] : null;
    const line = `- ${word}, page ${source.page}${code ? ` (Excl${code.padStart(2, '0')})` : ''}`;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out;
}

/** The person's own words, as typed; a question that carries a contact value or an identifier becomes the placeholder (the person types it again). */
export function draftQuestion(question, unsafe = () => false) {
  const text = String(question ?? '').normalize('NFKC').replace(/\r\n?/g, '\n').trim();
  if (text.length === 0 || text.length > EMAIL_DRAFT_LIMITS.question || unsafe(text)) return DEPENDS_EMAIL_COPY.questionPlaceholder;
  return text;
}

/**
 * The e-mail draft: { subject, body }. `unsafe(text)` is the guard's own check (a contact value or an identifier); the draft never carries either.
 * Returns null when the finished draft would still fail it or break a limit (fail closed: no draft, never a repaired one).
 */
export function buildDependsEmailDraft({ question, planName = null, sources = [], unsafe = () => false } = {}) {
  const subject = draftSubject({ planName, unsafe });
  const cites = draftCites(sources);
  const C = DEPENDS_EMAIL_COPY;
  const body = [
    C.greeting, '',
    C.intro, '',
    draftQuestion(question, unsafe), '',
    ...(cites.length > 0 ? [C.citeIntro, ...cites, ''] : []),
    C.ask, '',
    C.policyNumberLine, '',
    C.signOff, C.namePlaceholder,
  ].join('\n');
  if (subject.length > EMAIL_DRAFT_LIMITS.subject || body.length > EMAIL_DRAFT_LIMITS.body) return null;
  if (unsafe(subject) || unsafe(body)) return null;
  return { subject, body };
}

/**
 * Adds the insurer contact actions to a card the guard has already passed: a show_contact action for the holder phone and one for the holder
 * e-mail (with the draft), using the fixed SHOW_CONTACT_LABELS (they never say "call"). Only on a card whose final verdict is `depends` or
 * `partly_covered` and whose answer opens with the Depends lead. Any id that is not a valid claims or service contact of the right kind is skipped; a card already at the action
 * limit gets nothing more. Returns the card unchanged when nothing can be added or the result would not validate (the answer itself never changes).
 *   dependsContact: { phoneId, emailId, question, planName }
 */
export function attachDependsContact(card, contacts, dependsContact, { unsafe = () => false } = {}) {
  if (!dependsContact || !DEPENDS_CARD_VERDICTS.includes(card?.verdict)) return card;
  if (typeof card.answer !== 'string' || !card.answer.startsWith(`${ANSWER_CARD_VERDICT_LEADS[card.verdict]} `)) return card;
  const actions = [...(card.actions ?? [])];
  const before = actions.length;
  for (const [id, kind] of [[dependsContact.phoneId, 'phone'], [dependsContact.emailId, 'email']]) {
    if (typeof id !== 'string' || id.length === 0 || actions.length >= ANSWER_CARD_LIMITS.actions) continue;
    const contact = contacts?.[id];
    if (!isValidContact(contact) || contact.kind !== kind || !PURPOSES.has(contact.purpose) || actions.some(action => action.contactId === id)) continue;
    const action = { kind: 'show_contact', label: SHOW_CONTACT_LABELS[kind][contact.purpose], contactId: id };
    if (kind === 'email') {
      const draft = buildDependsEmailDraft({ question: dependsContact.question, planName: dependsContact.planName, sources: card.sources, unsafe });
      if (!draft) continue;
      action.emailDraft = draft;
    }
    actions.push(action);
  }
  if (actions.length === before) return card;
  const next = { ...card, actions };
  return validateAnswerCardShape(next).valid ? next : card;
}

/**
 * The one holding a Depends answer is about: the single cited holding, or the only one in scope when nothing is cited. With two candidates, or a
 * cited holding outside the scope, there is no safe insurer to show, so null.
 */
export function dependsHoldingId({ sources = [], holdingIds = [] } = {}) {
  const cited = [...new Set(sources.map(source => source?.holdingId).filter(id => typeof id === 'string' && id.length > 0))];
  const candidate = cited.length === 1 ? cited[0] : cited.length === 0 && holdingIds.length === 1 ? holdingIds[0] : null;
  return holdingIds.includes(candidate) ? candidate : null;
}

/** The holder phone and e-mail of a contact lookup result, or null when neither is a valid claims or service contact. */
export function readDependsContact(found) {
  const list = Array.isArray(found?.contacts) ? found.contacts : [];
  const [phone, email] = ['phone', 'email'].map(kind => pickInsurerContact(list.filter(contact => contact?.kind === kind), { use: 'holder' }));
  if (!phone && !email) return null;
  const contacts = Object.fromEntries([phone, email].filter(Boolean).map(contact => [contact.id, contact]));
  return { phone, email, contacts, planName: found.planName ?? null };
}

// FOR LEGAL REVIEW: every user-visible string of the reason line. {A} and {B} are contact labels, never contact values.
export const DEPENDS_REASON_COPY = Object.freeze({
  wording: "Why it depends: the printed lines are the plan's general text and do not settle your case on their own.",
  own: 'Why it depends: the printed lines do not settle your case on their own.',
  none: 'Why it depends: I found no printed line that settles this.',
  settle: 'What settles it: your insurer can confirm whether this applies to you.',
  one: 'The {A} is shown with this answer.',
  two: 'The {A} and the {B} are shown with this answer.',
});

/**
 * The reason line's `basis`, from everything the turn was built on (`items`: its wording lines and policy facts), never the card's capped
 * source list. `user_declaration` does not mean unprinted: a confirmed printed reading and the pre-existing disease block carry it. So
 * 'wording' (general text) needs insurer wording only, with no such block and no open conflict between readings (`otherPrint`); any other printed line is 'own'; 'none' (no printed line found)
 * needs nothing used at all, the insurer wording read and a caller who may read policy facts. Everything else is 'rule' (no reason claimed).
 */
export function dependsReasonBasis({ items = [], otherPrint = false, wordingRead = false, mayReadFacts = false } = {}) {
  if (items.some(item => item.tier === 'own_pdf')) return 'own';
  const general = items.filter(item => item.tier === 'ida_wording').length;
  if (general > 0) return general === items.length && !otherPrint ? 'wording' : 'own';
  return items.length === 0 && !otherPrint && wordingRead === true && mayReadFacts === true ? 'none' : 'rule';
}

/**
 * Why the answer depends and what settles it, or null when there is nothing to add. `basis`: 'wording' (insurer wording only), 'own' (printed lines, not only
 * the insurer's general ones), 'none' (no line found), 'rule' (the answer already gives its own reason). An unknown basis is treated as 'rule', so no reason is claimed that code cannot back.
 */
export function dependsReasonLine({ text = '', basis = 'wording', held = null } = {}) {
  const C = DEPENDS_REASON_COPY;
  const parts = [];
  if (!text.includes('What settles it:')) {
    const why = basis === 'wording' ? C.wording : basis === 'own' ? C.own : basis === 'none' ? C.none : null;
    if (why && !text.includes('Why it depends:')) parts.push(why);
    parts.push(C.settle);
  }
  const labels = [held?.phone, held?.email]
    .filter(contact => isValidContact(contact))
    .map(contact => SHOW_CONTACT_LABELS[contact.kind][contact.purpose])
    .filter(Boolean)
    .map(label => label[0].toLowerCase() + label.slice(1));
  if (labels.length > 0) parts.push((labels.length === 2 ? C.two : C.one).replace('{A}', labels[0]).replace('{B}', labels[1]));
  return parts.length > 0 ? parts.join(' ') : null;
}
