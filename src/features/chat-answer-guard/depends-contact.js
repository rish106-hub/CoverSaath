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
import { isValidContact } from './insurer-contact.js';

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
