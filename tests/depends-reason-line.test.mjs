// Depends contact card (design dep-contact, D1-D8). When the final card verdict is `depends` and the answer opens with the Depends lead, the card
// shows the insurer's holder phone and holder e-mail as show_contact actions (values attached by the guard only) and an e-mail draft built by code.
// Every other answer (Yes, No, not found, a decline, a non-owner) gets no contact actions; no contact found means no card and the reply is unchanged.
// Insurer names follow raw-docs links/insurer-contacts.csv (purpose shapes per insurer); every contact VALUE here is synthetic. No database, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FINAL_CLAIM_DECISION_LINE } from '../src/contracts/answer-card.js';
import { readFileSync } from 'node:fs';
import { ANSWER_CARD_CONTRACT, EMAIL_DRAFT_LIMITS, SHOW_CONTACT_LABELS, validateAnswerCardShape } from '../src/contracts/answer-card.js';
import { GUARD_CHECK_IDS, containsContactValue, containsIdentifier, guardAnswerCard } from '../src/features/chat-answer-guard/index.js';
import { DEPENDS_EMAIL_COPY, buildDependsEmailDraft, draftSubject } from '../src/features/chat-answer-guard/depends-contact.js';
import { createHoldingContactLookup } from '../src/backend/services/insurer-contacts.js';
import { DEPENDS_REASON_COPY, dependsReasonBasis, dependsReasonLine } from '../src/features/chat-answer-guard/depends-contact.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { VERDICT_CLOCK, VERDICT_FACTS } from './fixtures/chat-quality/verdict-facts-v1.mjs';

const corpus = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/verdict-corpus-v1.json', import.meta.url), 'utf8'));
const DEPENDS_LEAD = 'Depends - check with your insurer.';
const FLAGS = { ...corpus.flags, CHAT_VERDICT_ENABLED: 'true' };
const FLAG_ON = { ...FLAGS, CHAT_DEPENDS_CONTACT_ENABLED: 'true' };
const PLAN = 'Synthetic Family Health Plan';
const UIN = 'SYNHLIP26001V012526';

// Contact shapes per insurer as the CSV tags them (holder-eligible = claims or service). Values are synthetic.
const phone = (id, purpose, documents = 1) => ({ id, kind: 'phone', value: `1800-000-${String(documents).padStart(4, '0')}`, purpose, documents, source: null });
const email = (id, purpose, documents = 1) => ({ id, kind: 'email', value: `${purpose}.${id}@example.test`, purpose, documents, source: null });
const INSURERS = Object.freeze({
  // Star Health and Allied: service phones and a service e-mail, plus grievance and untagged rows.
  star: { name: 'Star Health and Allied Insurance Company Limited', contacts: [phone('star-p1', 'service', 7), phone('star-p2', 'service', 2), email('star-e1', 'service', 3), email('star-g', 'grievance', 9), { ...phone('star-x', 'service', 1), purpose: null }] },
  // ICICI Lombard: one service phone and one service e-mail.
  icici: { name: 'ICICI Lombard General Insurance Company Limited', contacts: [phone('icici-p', 'service', 4), email('icici-e', 'service', 2)] },
  // HDFC ERGO: claims and service e-mails only (no holder phone in the CSV).
  hdfc: { name: 'HDFC ERGO General Insurance Company Limited', contacts: [email('hdfc-e1', 'service', 2), email('hdfc-e2', 'claims', 1), email('hdfc-g', 'grievance', 5)] },
  // Bajaj General: service phones only (no holder e-mail in the CSV).
  bajaj: { name: 'Bajaj General Insurance Limited', contacts: [phone('bajaj-p1', 'service', 3), phone('bajaj-o', 'other', 8)] },
  // Aditya Birla Health: untagged rows only, so nothing is holder-eligible.
  birla: { name: 'Aditya Birla Health Insurance Co. Limited', contacts: [{ ...phone('birla-p', 'service', 15), purpose: null }, { ...email('birla-e', 'service', 15), purpose: null }] },
});
const EXPECTED = Object.freeze({
  star: { phone: 'star-p1', email: 'star-e1' },
  icici: { phone: 'icici-p', email: 'icici-e' },
  hdfc: { phone: null, email: 'hdfc-e2' },
  bajaj: { phone: 'bajaj-p1', email: null },
  birla: null,
});

const lookupFor = (key, extra = {}) => {
  const calls = [];
  return { calls, async forHolding(args) { calls.push(args); return { contacts: INSURERS[key].contacts, planName: PLAN, uin: UIN, ...extra }; } };
};
const chatFor = (options = {}) => createOfflineChat({ mode: 'ok', env: FLAG_ON, householdMemory: true, taskAware: true, ...options });
const contactActions = card => (card?.actions ?? []).filter(action => action.kind === 'show_contact');
const withoutActions = card => { const { actions, ...rest } = card; return rest; };
const unsafe = text => containsContactValue(text) || containsIdentifier(text);

// ---- Chat service rows (the real chat v1 service over the offline harness) ----


// #842 part 2: CHAT_DEPENDS_REASON_ENABLED. Every Depends answer says why and what settles it, and names the held contact by its label only.
const REASON = { ...FLAG_ON, CHAT_DEPENDS_REASON_ENABLED: 'true' };
const question = corpus.rows[7].question;
const isDepends = answer => ['depends', 'partly_covered'].includes(answer?.card?.verdict);

test('p2-1 a held contact: the reply names it by label, the card shows its value, the text never holds the value', async () => {
  const base = await chatFor({ env: FLAGS }).ask(question);
  const { answer } = await chatFor({ env: REASON, insurerContactLookup: lookupFor('star') }).ask(question);
  assert.equal(answer.card.verdict, 'depends');
  assert.ok(answer.answer.startsWith(base.answer.answer), 'the line is added after the unchanged answer');
  assert.match(answer.answer, /What settles it: your insurer can confirm/);
  assert.match(answer.answer, /(?:is|are) shown with this answer\.$/);
  assert.ok(contactActions(answer.card).length > 0);
  assert.equal(containsContactValue(answer.answer), false);
  assert.deepEqual(answer.card.sources, base.answer.card.sources);
});

test('p2-2 no contact held, a throw, or the contact switch off: the reason stays, no contact is named', async () => {
  const cases = [
    { env: REASON, insurerContactLookup: { forHolding: async () => null } },
    { env: REASON, insurerContactLookup: { forHolding: async () => { throw new Error('down'); } } },
    { env: { ...FLAGS, CHAT_DEPENDS_REASON_ENABLED: 'true' }, insurerContactLookup: lookupFor('star') },
  ];
  for (const options of cases) {
    const { answer } = await chatFor(options).ask(question);
    assert.match(answer.answer, /What settles it:/);
    assert.doesNotMatch(answer.answer, /shown with this answer/);
    assert.equal(contactActions(answer.card).length, 0);
  }
});

test('p2-3 the switch is off unless exactly "true": the reply is identical to base', async () => {
  const run = async env => { const { answer } = await chatFor({ env, insurerContactLookup: lookupFor('star') }).ask(question); return JSON.stringify([answer.answer, answer.card, answer.sources]); };
  const base = await run(FLAG_ON);
  for (const value of ['TRUE', '1', '', 'false']) assert.equal(await run({ ...FLAG_ON, CHAT_DEPENDS_REASON_ENABLED: value }), base, value);
});

test('p2-4 no answer other than Depends gets the line, and no verdict changes', async () => {
  let others = 0;
  for (const row of corpus.rows) {
    const base = await chatFor({ env: FLAGS }).ask(row.question);
    const on = await chatFor({ env: REASON, insurerContactLookup: lookupFor('star') }).ask(row.question);
    assert.equal(on.answer?.card?.verdict, base.answer?.card?.verdict, row.question);
    if (isDepends(base.answer)) { assert.match(on.answer.answer, /What settles it:/, row.question); continue; }
    others += 1;
    assert.equal(on.answer?.answer, base.answer?.answer, row.question);
  }
  assert.ok(others > 0);
});

test('p2-5 a claim-shaped Depends keeps its fixed last line, and the rest of the answer is unchanged around the reason line', async () => {
  const ask = 'Can I claim for cataract surgery?';
  const base = await chatFor({ env: FLAGS }).ask(ask);
  assert.equal(base.answer.card.verdict, 'depends');
  assert.ok(base.answer.answer.endsWith(FINAL_CLAIM_DECISION_LINE));
  const { answer } = await chatFor({ env: REASON, insurerContactLookup: lookupFor('star') }).ask(ask);
  assert.ok(answer.answer.endsWith(FINAL_CLAIM_DECISION_LINE));
  assert.equal(answer.answer.replace(/\n\n(?:Why it depends:|What settles it:)[^\n]*/, ''), base.answer.answer);
  assert.match(answer.answer, /What settles it:/);
});

test('p2-6 a waiting-period answer for a named member: the reply is the card text, with what settles it and no second "why"', async () => {
  const PED = { CHAT_VERDICT_ENABLED: 'true', CHAT_PED_CONTEXT_ENABLED: 'true', CHAT_CONTACT_MEMBERS_ENABLED: 'true', CHAT_MEMBER_ANSWERS_ENABLED: 'true', CHAT_DEPENDS_CONTACT_ENABLED: 'true' };
  for (const ask of ["Sunita's diabetes waiting period", 'Is diabetes covered for my father?']) {
    const options = { pedFamily: true, insurerContactLookup: lookupFor('star') };
    const base = await chatFor({ ...options, env: PED }).ask(ask);
    const { answer } = await chatFor({ ...options, env: { ...PED, CHAT_DEPENDS_REASON_ENABLED: 'true' } }).ask(ask);
    assert.equal(base.answer.card.verdict, 'depends', ask);
    assert.equal(answer.card.verdict, 'depends', ask);
    assert.equal(answer.answer, answer.card.answer, ask);
    assert.match(answer.answer, /What settles it:/, ask);
    assert.doesNotMatch(answer.answer, /Why it depends:/, ask);
  }
});

// KNO-327: the "why" sentence follows everything the turn used, not the card's capped sources. A user_declaration source may restate a
// printed line, so it never proves that none was found.
const { wording: GENERAL, own: OWN_LINES, none: NO_LINE, settle: SETTLE } = DEPENDS_REASON_COPY;
const WHY_OFF = { CHAT_VERDICT_ENABLED: 'true' };
const OWN_CLAUSE = [{ clauseId: 'c-own-1', page: 3, kind: 'benefit', text: 'Domiciliary Treatment: Covered up to Rs 40,000, subject to prior approval by the Company' }];
const reading = (factKey, value, quote) => ({ factKey, value, page: 2, quote });
// Two policies whose schedules disagree, so the answer lists the person's own schedule readings and stays Depends.
const SCHEDULES = Object.freeze({
  h1: [reading('maternity_covered', { value: true }, 'Maternity Benefit: Yes'), reading('waiting_maternity', { days: 1095 }, 'Maternity waiting period: 36 months')],
  h2: [reading('maternity_covered', { value: false }, 'Maternity: Not Covered')],
});
const PED_ASK = { CHAT_VERDICT_ENABLED: 'true', CHAT_PED_CONTEXT_ENABLED: 'true', CHAT_CONTACT_MEMBERS_ENABLED: 'true', CHAT_MEMBER_ANSWERS_ENABLED: 'true' };

/** Flag off then on; only the answer text may differ, by the reason line. Returns the tiers and the added line. */
async function reasonOf(options, ask) {
  const run = async env => (await createOfflineChat({ mode: 'failure', taskAware: true, ...options, env }).ask(ask)).answer;
  const base = await run(options.env);
  const on = await run({ ...options.env, CHAT_DEPENDS_REASON_ENABLED: 'true' });
  assert.equal(base.card.verdict, 'depends', ask);
  assert.equal(on.card.verdict, base.card.verdict, ask);
  assert.deepEqual(on.card.sources, base.card.sources, ask);
  assert.deepEqual(on.card.actions, base.card.actions, ask);
  assert.deepEqual(on.sources, base.sources, ask);
  const line = on.answer.match(/\n\n((?:Why it depends:|What settles it:)[^\n]*)/)?.[1] ?? '';
  assert.equal(on.answer.replace(`\n\n${line}`, () => ''), base.answer, ask);
  return { tiers: [...new Set((base.card.sources ?? []).map(source => source.tier))], line };
}

test('327-a the person\'s own schedule facts are never called the plan\'s general text', async () => {
  const got = await reasonOf({ env: WHY_OFF, linked: false, ownClauses: [], holdingIds: ['h1', 'h2'], factsByHolding: SCHEDULES }, 'Is maternity covered?');
  assert.deepEqual(got, { tiers: ['own_pdf'], line: `${OWN_LINES} ${SETTLE}` });
});

test('327-b a line from the person\'s own policy document is not the plan\'s general text', async () => {
  const got = await reasonOf({ env: WHY_OFF, linked: false, ownClauses: OWN_CLAUSE, ownFacts: [], mayReadFacts: true }, 'Is domiciliary treatment covered?');
  assert.deepEqual(got, { tiers: ['own_pdf'], line: `${OWN_LINES} ${SETTLE}` });
});

test('327-b2 a member without fact access gets no line from the owner\'s policy document, so no Depends and no reason sentence', async () => {
  const run = async flag => (await createOfflineChat({ mode: 'failure', taskAware: true, linked: false, ownClauses: OWN_CLAUSE, ownFacts: [], mayReadFacts: false,
    env: { ...WHY_OFF, CHAT_DEPENDS_REASON_ENABLED: flag } }).ask('Is domiciliary treatment covered?')).answer;
  const [off, on] = [await run('false'), await run('true')];
  assert.equal(on.card.verdict, 'unknown');
  assert.deepEqual(on.card.sources ?? [], []);
  assert.deepEqual(on.sources ?? [], []);
  assert.doesNotMatch(on.answer, /Why it depends:|What settles it:/);
  assert.doesNotMatch(JSON.stringify(on), /40,000|prior approval/);
  assert.equal(on.answer, off.answer);
});

test('327-c only what the person told us: no printed line is claimed, and none is denied', async () => {
  const got = await reasonOf({ env: PED_ASK, pedFamily: true }, 'Is cancer covered for my mother?');
  assert.deepEqual(got, { tiers: ['user_declaration'], line: SETTLE });
});

test('327-d insurer wording alone keeps the general-text sentence', async () => {
  const got = await reasonOf({ env: WHY_OFF }, 'Is maternity covered?');
  assert.deepEqual(got, { tiers: ['ida_wording'], line: `${GENERAL} ${SETTLE}` });
});

test('327-e the basis per turn: general text only for insurer wording alone, no printed line only when nothing was used', () => {
  const basis = (tiers, extra = {}) => dependsReasonBasis({ items: tiers.map(tier => ({ tier })), mayReadFacts: true, wordingRead: true, ...extra });
  assert.equal(basis(['ida_wording']), 'wording');
  assert.equal(basis(['ida_wording', 'own_pdf', 'user_declaration']), 'own');
  assert.equal(basis(['ida_wording', 'user_declaration']), 'own');
  assert.equal(basis(['ida_wording'], { otherPrint: true }), 'own');
  assert.equal(basis([]), 'none');
  for (const [tiers, extra] of [[['user_declaration'], {}], [['unheard_of'], {}], [[], { otherPrint: true }], [[], { wordingRead: false }], [[], { mayReadFacts: false }]]) {
    assert.equal(basis(tiers, extra), 'rule', JSON.stringify([tiers, extra]));
    assert.equal(dependsReasonLine({ basis: basis(tiers, extra) }), SETTLE);
  }
});

test('327-f two confirmed readings that disagree: they are printed, so no "no printed line"', async () => {
  // Each printed reading plus the row confirmReading writes for it.
  const confirmed = Object.fromEntries(Object.entries(SCHEDULES).map(([id, list]) => [id, [...list, ...list.map((fact, index) => ({
    ...fact, tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'reading_confirm', resolvesFactIds: [`fact-${id}-${index}`],
  }))]]));
  const got = await reasonOf({ env: WHY_OFF, linked: false, ownClauses: [], holdingIds: ['h1', 'h2'], factsByHolding: confirmed }, 'Is maternity covered?');
  assert.deepEqual(got, { tiers: ['user_declaration'], line: SETTLE });
});

test('327-g schedule facts pushed off the capped card by the illness block still count as printed', async () => {
  const got = await reasonOf({ env: PED_ASK, pedFamily: true, linked: false, ownClauses: [], holdingIds: ['h1', 'h2'], factsByHolding: { ...SCHEDULES, h1: [...SCHEDULES.h1, reading('waiting_ped', { days: 1095 }, 'PED waiting period: 36 months')] } },
    'Is maternity covered for my wife with diabetes, cancer and asthma?');
  assert.deepEqual(got, { tiers: ['user_declaration'], line: `${OWN_LINES} ${SETTLE}` });
});

test('327-h an illness block that restates a printed wait claims no missing line', async () => {
  for (const ask of ['Is diabetes covered for my father?', 'Is diabetes covered for my mother?', 'Is foot ulcer admission covered for my father with diabetes?']) {
    const got = await reasonOf({ env: PED_ASK, pedFamily: true }, ask);
    assert.deepEqual(got, { tiers: ['user_declaration'], line: SETTLE }, ask);
  }
});

test('327-i two readings that openly conflict: insurer wording is not the only print, with or without a tappable choice', async () => {
  for (const [alternativesOf, choices] of [[value => [{ value }], 2], [() => [{ value: true }, { value: false }], 0]]) {
    const conflicting = value => ({ ...reading('maternity_covered', null, `Maternity: ${value ? 'Yes' : 'No'}`), status: 'conflicting', alternatives: alternativesOf(value) });
    const options = { env: WHY_OFF, ownFacts: [conflicting(true), conflicting(false)], conflicts: [{ id: 'conflict-1', factKey: 'maternity_covered', candidateFactIds: ['fact-0', 'fact-1'] }] };
    assert.deepEqual(await reasonOf(options, 'Is maternity covered?'), { tiers: ['ida_wording'], line: `${OWN_LINES} ${SETTLE}` });
    const { answer } = await createOfflineChat({ mode: 'failure', taskAware: true, ...options }).ask('Is maternity covered?');
    assert.equal(answer.card.choices?.length ?? 0, choices);
  }
});
