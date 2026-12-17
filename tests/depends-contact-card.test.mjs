// Depends contact card (design dep-contact, D1-D8). When the final card verdict is `depends` and the answer opens with the Depends lead, the card
// shows the insurer's holder phone and holder e-mail as show_contact actions (values attached by the guard only) and an e-mail draft built by code.
// Every other answer (Yes, No, not found, a decline, a non-owner) gets no contact actions; no contact found means no card and the reply is unchanged.
// Insurer names follow raw-docs links/insurer-contacts.csv (purpose shapes per insurer); every contact VALUE here is synthetic. No database, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ANSWER_CARD_CONTRACT, EMAIL_DRAFT_LIMITS, SHOW_CONTACT_LABELS, validateAnswerCardShape } from '../src/contracts/answer-card.js';
import { GUARD_CHECK_IDS, containsContactValue, containsIdentifier, guardAnswerCard } from '../src/features/chat-answer-guard/index.js';
import { DEPENDS_EMAIL_COPY, buildDependsEmailDraft, draftSubject } from '../src/features/chat-answer-guard/depends-contact.js';
import { createHoldingContactLookup } from '../src/backend/services/insurer-contacts.js';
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

test('row 1-4 Depends gets the card: per insurer, phone and e-mail picked holder-first; values attached by the guard; answer and the rest of the card unchanged', async () => {
  const question = corpus.rows[7].question; // "Is cataract surgery covered?" -> depends (arm A)
  const base = await chatFor({ env: FLAGS }).ask(question);
  assert.equal(base.answer.card.verdict, 'depends');
  for (const key of ['star', 'icici', 'hdfc', 'bajaj']) {
    const lookup = lookupFor(key);
    const { answer } = await chatFor({ insurerContactLookup: lookup }).ask(question);
    assert.equal(lookup.calls.length, 1, key);
    assert.equal(answer.answer, base.answer.answer, `${key}: the reply text never changes`);
    assert.ok(answer.answer.startsWith(DEPENDS_LEAD), key);
    assert.deepEqual(withoutActions(answer.card), withoutActions(base.answer.card), `${key}: only actions differ`);
    const shown = contactActions(answer.card);
    const want = EXPECTED[key];
    assert.deepEqual(shown.map(action => action.contactId), [want.phone, want.email].filter(Boolean), key);
    for (const action of shown) {
      const source = INSURERS[key].contacts.find(contact => contact.id === action.contactId);
      assert.deepEqual(action.contact, { kind: source.kind, value: source.value }, `${key}: value from the trusted contact`);
      assert.equal(action.label, SHOW_CONTACT_LABELS[source.kind][source.purpose]);
      assert.doesNotMatch(action.label, /call/i, 'D8: no label says call');
      if (source.kind === 'email') {
        assert.equal(action.emailDraft.subject, `Question about my ${PLAN} policy`, 'no UIN in the subject');
        assert.ok(action.emailDraft.body.includes(question), 'the question verbatim');
        assert.equal(containsContactValue(action.emailDraft.subject) || containsContactValue(action.emailDraft.body), false, 'D4');
        assert.ok(action.emailDraft.body.includes('[Your policy number]') && action.emailDraft.body.endsWith('[Your name]'));
      } else assert.equal(action.emailDraft, undefined, 'a phone action carries no draft');
    }
    assert.equal(validateAnswerCardShape(answer.card).valid, true);
    assert.ok(!JSON.stringify(answer).includes(UIN), `${key}: a UIN handed back by the lookup never reaches the answer event`);
  }
});

test('row 5 no holder contact (untagged only), empty list, null lookup, a throw and a timeout: no card, reply and card unchanged', async () => {
  const question = corpus.rows[7].question;
  const base = await chatFor({ env: FLAGS }).ask(question);
  const lookups = [
    lookupFor('birla'),
    { async forHolding() { return { contacts: [], planName: PLAN, uin: UIN }; } },
    { async forHolding() { return null; } },
    { async forHolding() { throw new Error('synthetic lookup failure'); } },
    { async forHolding() { return new Promise(() => {}); } },
  ];
  for (const [index, lookup] of lookups.entries()) {
    const { answer } = await chatFor({ insurerContactLookup: lookup }).ask(question);
    assert.deepEqual(answer.card, base.answer.card, `lookup ${index}`);
    assert.equal(answer.answer, base.answer.answer);
  }
});

test('row 6 Yes and No answers get no card and make no lookup', async () => {
  const options = { ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK };
  const yes = lookupFor('star');
  const room = await chatFor({ ...options, insurerContactLookup: yes }).ask(corpus.rows[12].question);
  assert.equal(room.answer.card.verdict, 'covered');
  assert.equal(contactActions(room.answer.card).length, 0);
  assert.equal(yes.calls.length, 0);
  const no = lookupFor('icici');
  const knee = await chatFor({ ...options, insurerContactLookup: no }).ask('Is knee replacement covered from day one?');
  assert.equal(knee.answer.card.verdict, 'not_covered');
  assert.equal(contactActions(knee.answer.card).length, 0);
  assert.equal(no.calls.length, 0);
});

test('row 7 Depends read from the own schedule (names a 730-day wait and an end date): the draft holds no schedule value and no quote', async () => {
  const options = { ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK };
  const lookup = lookupFor('hdfc');
  const { answer } = await chatFor({ ...options, insurerContactLookup: lookup }).ask(corpus.rows[4].question); // maternity -> depends, names a date
  assert.equal(answer.card.verdict, 'depends');
  assert.ok(answer.answer.startsWith(DEPENDS_LEAD));
  const draft = contactActions(answer.card).find(action => action.emailDraft)?.emailDraft;
  assert.ok(draft, 'the e-mail action carries a draft');
  // The answer names schedule-derived values (a date, a day count); the draft never repeats one.
  for (const value of ['2028', '730', 'Jan']) assert.ok(!draft.body.includes(value) && !draft.subject.includes(value), value);
  for (const source of answer.card.sources) if (source.quote) assert.ok(!draft.body.includes(source.quote), 'never a source quote');
});

test('row 8 not-found, decline and non-owner turns get no card and make no lookup', async () => {
  const notFound = lookupFor('star');
  const caseRow = await chatFor({ insurerContactLookup: notFound }).ask(corpus.rows[10].question);
  assert.equal(caseRow.answer.card.verdict, 'unknown');
  assert.equal(contactActions(caseRow.answer.card).length, 0);
  for (const question of ['Should I take insulin for my diabetes?', 'What is my policy number?', 'Which policy should I buy?']) {
    const lookup = lookupFor('icici');
    const { answer } = await chatFor({ insurerContactLookup: lookup }).ask(question);
    assert.equal(answer.card.verdict, 'unknown', question);
    assert.equal(contactActions(answer.card).length, 0, question);
    assert.equal(lookup.calls.length, 0, question);
  }
  // A non-owner member gets no code verdict in this harness (S1 pin 9), so the turn is not Depends: this row proves no card and no lookup for a
  // non-owner, but NOT the owner-only gate itself (residual: no harness shape gives a non-owner a Depends card).
  const member = lookupFor('star');
  const { answer } = await chatFor({ insurerContactLookup: member, mayReadFacts: false }).ask(corpus.rows[7].question);
  assert.notEqual(answer.card.verdict, 'depends');
  assert.equal(contactActions(answer.card).length, 0);
  assert.equal(member.calls.length, 0, 'a non-owner turn never looks up the insurer');
  assert.equal(notFound.calls.length, 0);
});

test('row 9 switch off (unset or not exactly "true"): no lookup and the card is byte-identical to base', async () => {
  const question = corpus.rows[7].question;
  const base = await chatFor({ env: FLAGS }).ask(question);
  for (const value of [undefined, 'TRUE', '1', 'yes']) {
    const lookup = lookupFor('star');
    const env = { ...FLAGS, ...(value === undefined ? {} : { CHAT_DEPENDS_CONTACT_ENABLED: value }) };
    const { answer } = await chatFor({ env, insurerContactLookup: lookup }).ask(question);
    assert.deepEqual(answer, { ...base.answer, created_at: answer.created_at, elapsed_ms: answer.elapsed_ms }, String(value));
    assert.equal(lookup.calls.length, 0);
  }
});

test('row 10 two holdings in scope: the insurer is that of the one holding the card cites, whatever the holding order', async () => {
  for (const holdingIds of [['hold-quality', 'holding-b'], ['holding-b', 'hold-quality']]) {
    const lookup = lookupFor('icici');
    const { answer } = await chatFor({ insurerContactLookup: lookup, holdingIds }).ask(corpus.rows[9].question); // cancer -> depends, cites hold-quality
    assert.equal(answer.card.verdict, 'depends');
    assert.deepEqual([...new Set(answer.card.sources.map(source => source.holdingId))], ['hold-quality']);
    assert.deepEqual(lookup.calls, [{ householdId: 'hh-quality', holdingId: 'hold-quality' }], String(holdingIds));
    assert.deepEqual(contactActions(answer.card).map(action => action.contactId), ['icici-p', 'icici-e']);
  }
  // Residual (no harness shape yields it): a Depends card that cites no holding while two holdings are in scope must give no lookup.
});

// ---- Guard and contract rows (pure) ----

const dependsCard = (overrides = {}) => ({
  contract: ANSWER_CARD_CONTRACT, status: 'evidence_found', verdict: 'depends', ruleResultId: 'answer_depends:turn',
  headline: 'The wording lists cataract with a waiting period.', explanation: '',
  conditions: [], gaps: [], followups: [], speech: null, legalReview: 'pending',
  sources: [
    { id: 'w-1', factIds: [], tier: 'ida_wording', status: 'extracted_unverified', view: null, page: 12, clause: null, quote: 'Excl18 Cataract is excluded for the first 24 months.' },
    { id: 'f-1', factIds: ['fact-si'], tier: 'own_pdf', status: 'extracted_unverified', view: null, page: 3, clause: null, quote: 'Sum Insured Rs 5,00,000 Insured Sunita Verma' },
  ],
  actions: [],
  answer: `${DEPENDS_LEAD} The wording lists cataract with a waiting period.`,
  ...overrides,
});
const EVIDENCE = { 'w-1': { text: 'Excl18 Cataract is excluded for the first 24 months.', values: [], factIds: [] }, 'f-1': { text: 'Sum Insured Rs 5,00,000 Insured Sunita Verma', values: [], factIds: ['fact-si'] } };
const RULES = { 'answer_depends:turn': { verdict: 'depends', values: [], inputs: [] } };
const trusted = key => Object.fromEntries(INSURERS[key].contacts.map(contact => [contact.id, contact]));
const guardWith = (card, key, dependsContact) => guardAnswerCard({ card, evidence: EVIDENCE, ruleResults: RULES, contacts: trusted(key), dependsContact });

test('row 11 guard: Depends + ids -> actions with values; the cite is page and code only, never a quote or schedule value', () => {
  const result = guardWith(dependsCard(), 'star', { phoneId: 'star-p1', emailId: 'star-e1', question: 'Is cataract surgery covered for my mother?', planName: PLAN, uin: UIN });
  assert.equal(result.released, true);
  const [call, mail] = result.card.actions;
  assert.deepEqual(call, { kind: 'show_contact', label: 'Customer care helpline', contactId: 'star-p1', contact: { kind: 'phone', value: '1800-000-0007' } });
  assert.equal(mail.contact.value, 'service.star-e1@example.test');
  assert.match(mail.emailDraft.body, /- Policy wording, page 12 \(Excl18\)\n- My policy document, page 3\n/);
  for (const leak of ['5,00,000', 'Sunita', 'Sum Insured', '24 months', '@']) assert.ok(!mail.emailDraft.body.includes(leak), leak);
  assert.ok(Object.isFrozen(mail.emailDraft), 'released card is frozen');
});

test('row 11b guard: an existing action (a C9 "Is this right?") stays first; the contacts follow it; the cite of a plain card is page only', () => {
  const card = dependsCard({ actions: [{ kind: 'answer_question', label: 'Is this right?', factId: 'fact-si' }], sources: [dependsCard().sources[1]] });
  const result = guardAnswerCard({ card, evidence: { 'f-1': EVIDENCE['f-1'] }, ruleResults: RULES, contacts: trusted('icici'), dependsContact: { phoneId: 'icici-p', emailId: 'icici-e', question: 'Is it covered?' } });
  assert.equal(result.released, true);
  assert.deepEqual(result.card.actions.map(action => action.kind), ['answer_question', 'show_contact', 'show_contact']);
  assert.match(result.card.actions[2].emailDraft.body, /\n- My policy document, page 3\n/);
  assert.doesNotMatch(result.card.actions[2].emailDraft.body, /Excl/);
});

test('row 12 guard: Yes, No, unknown and a depends card without the lead get no contact actions', () => {
  const ids = { phoneId: 'icici-p', emailId: 'icici-e', question: 'Is it covered?', planName: PLAN, uin: UIN };
  const unknown = guardAnswerCard({ card: dependsCard({ verdict: 'unknown', ruleResultId: null, answer: 'The wording lists cataract.' }), evidence: EVIDENCE, ruleResults: {}, contacts: trusted('icici'), dependsContact: ids });
  assert.equal(contactActions(unknown.card).length, 0);
  const noLead = guardWith(dependsCard({ answer: 'The wording lists cataract with a waiting period.' }), 'icici', ids);
  assert.equal(noLead.released, true);
  assert.equal(contactActions(noLead.card).length, 0);
  for (const verdict of ['covered', 'not_covered']) {
    const rules = { 'r-1': { verdict, values: [], inputs: [{ status: 'user_confirmed', factId: 'fact-si' }] } };
    const card = dependsCard({ verdict, ruleResultId: 'r-1', answer: `${verdict === 'covered' ? 'Yes.' : verdict === 'not_covered' ? 'No.' : DEPENDS_LEAD} The wording.` });
    const result = guardAnswerCard({ card, evidence: EVIDENCE, ruleResults: rules, contacts: trusted('icici'), dependsContact: ids });
    assert.equal(result.released, true, verdict);
    assert.equal(contactActions(result.card).length, 0, verdict);
  }
});

test('row 12b guard: partly_covered with the Depends lead gets the card; partly_covered without the lead gets none', () => {
  const rules = { 'r-1': { verdict: 'partly_covered', values: [], inputs: [{ status: 'user_confirmed', factId: 'fact-si' }] } };
  const ids = { phoneId: 'icici-p', emailId: 'icici-e', question: 'Is cataract partly covered?', planName: PLAN, uin: UIN };
  const withLead = guardAnswerCard({ card: dependsCard({ verdict: 'partly_covered', ruleResultId: 'r-1' }), evidence: EVIDENCE, ruleResults: rules, contacts: trusted('icici'), dependsContact: ids });
  assert.equal(withLead.released, true);
  assert.equal(withLead.card.verdict, 'partly_covered');
  assert.deepEqual(contactActions(withLead.card).map(action => action.contactId), ['icici-p', 'icici-e']);
  assert.equal(contactActions(withLead.card)[1].emailDraft.subject, `Question about my ${PLAN} policy`);
  assert.ok(!JSON.stringify(withLead.card).includes(UIN), 'a uin passed in never reaches the card');
  const noLead = guardAnswerCard({ card: dependsCard({ verdict: 'partly_covered', ruleResultId: 'r-1', answer: 'The wording lists cataract with a waiting period.' }), evidence: EVIDENCE, ruleResults: rules, contacts: trusted('icici'), dependsContact: ids });
  assert.equal(noLead.released, true);
  assert.equal(contactActions(noLead.card).length, 0);
});

test('row 13 guard: wrong kind, grievance, untagged, unknown id or an action limit already reached adds nothing', () => {
  const card = dependsCard();
  const cases = [
    ['star', { phoneId: 'star-e1', emailId: 'star-p1' }],
    ['star', { phoneId: null, emailId: 'star-g' }],
    ['star', { phoneId: 'star-x', emailId: null }],
    ['star', { phoneId: 'nobody', emailId: 'nobody-else' }],
  ];
  for (const [key, ids] of cases) {
    const result = guardWith(card, key, { ...ids, question: 'Is it covered?' });
    assert.equal(result.released, true, JSON.stringify(ids));
    assert.equal(contactActions(result.card).length, 0, JSON.stringify(ids));
  }
  const full = dependsCard({ actions: [{ kind: 'ask_followup', label: 'Ask a related question' }, { kind: 'ask_followup', label: 'Ask a related question' }, { kind: 'ask_followup', label: 'Ask a related question' }] });
  assert.equal(contactActions(guardWith(full, 'star', { phoneId: 'star-p1', emailId: 'star-e1', question: 'q' }).card).length, 0);
});

test('row 14 C10: a draft card that already carries emailDraft is dropped (only the guard attaches it)', () => {
  const card = dependsCard({ actions: [{ kind: 'show_contact', label: 'Customer care e-mail', contactId: 'star-e1', emailDraft: { subject: 'x', body: 'y' } }] });
  const result = guardAnswerCard({ card, evidence: EVIDENCE, ruleResults: RULES, contacts: trusted('star') });
  assert.equal(result.released, false);
  assert.ok(result.failedChecks.includes(GUARD_CHECK_IDS.contact));
});

test('row 15 draft: a question carrying a phone, an e-mail or an Aadhaar-like number becomes the placeholder; the fixed copy passes every check', () => {
  for (const question of ['Is cataract covered? call me on 9876543210', 'Is cataract covered? mail me at person@example.test', 'Is cataract covered? 1234 5678 9012']) {
    const draft = buildDependsEmailDraft({ question, planName: PLAN, uin: UIN, sources: [], unsafe });
    assert.ok(draft.body.includes(DEPENDS_EMAIL_COPY.questionPlaceholder), question);
    assert.equal(unsafe(draft.subject) || unsafe(draft.body), false, question);
  }
  const plain = buildDependsEmailDraft({ question: 'Mummy ka cataract covered hai?', sources: [], unsafe });
  assert.ok(plain.body.includes('Mummy ka cataract covered hai?'), 'the person\'s own words, any language');
  assert.equal(plain.subject, DEPENDS_EMAIL_COPY.subjectGeneric);
  assert.ok(plain.subject.length <= EMAIL_DRAFT_LIMITS.subject && plain.body.length <= EMAIL_DRAFT_LIMITS.body);
});

test('subject never doubles "my" when the plan name already starts with it (#687)', () => {
  assert.equal(draftSubject({ planName: 'my Optima Secure', unsafe }), 'Question about my Optima Secure policy');
  assert.equal(draftSubject({ planName: 'My Optima Secure', unsafe }), 'Question about my Optima Secure policy');
  assert.equal(draftSubject({ planName: 'Myopia Cover Plus', unsafe }), 'Question about my Myopia Cover Plus policy');
});

test('row 16 subject: "Question about my <plan name> policy", never a UIN (even one passed in); generic when the plan name is missing or unsafe; never cut', () => {
  assert.equal(draftSubject({ planName: PLAN, uin: UIN, unsafe }), `Question about my ${PLAN} policy`);
  assert.equal(draftSubject({ planName: PLAN, unsafe }), `Question about my ${PLAN} policy`);
  assert.equal(draftSubject({ planName: null, uin: UIN, unsafe }), DEPENDS_EMAIL_COPY.subjectGeneric);
  assert.equal(draftSubject({ planName: 'Plan care@example.test', unsafe }), DEPENDS_EMAIL_COPY.subjectGeneric);
  assert.equal(draftSubject({ planName: 'x'.repeat(81), unsafe }), DEPENDS_EMAIL_COPY.subjectGeneric);
  const draft = buildDependsEmailDraft({ question: 'Is it covered?', planName: PLAN, uin: UIN, sources: [], unsafe });
  assert.ok(!draft.subject.includes(UIN) && !draft.body.includes(UIN));
});

test('row 17 contract: emailDraft only on a show_contact e-mail action, exactly { subject, body }, within limits', () => {
  const base = dependsCard();
  const ok = { kind: 'show_contact', label: 'Customer care e-mail', contactId: 'c', contact: { kind: 'email', value: 'a@example.test' }, emailDraft: { subject: 's', body: 'b' } };
  assert.equal(validateAnswerCardShape({ ...base, actions: [ok] }).valid, true);
  const bad = [
    { ...ok, kind: 'grievance_path' },
    { ...ok, contact: { kind: 'phone', value: '1800-000-0001' } },
    { ...ok, contactId: undefined, contact: undefined },
    { ...ok, emailDraft: { subject: 's', body: 'b', to: 'x' } },
    { ...ok, emailDraft: { subject: '', body: 'b' } },
    { ...ok, emailDraft: { subject: 's\nBcc: x', body: 'b' } },
    { ...ok, emailDraft: { subject: 's'.repeat(EMAIL_DRAFT_LIMITS.subject + 1), body: 'b' } },
    { ...ok, emailDraft: { subject: 's', body: 'b'.repeat(EMAIL_DRAFT_LIMITS.body + 1) } },
    { ...ok, emailDraft: 'subject and body' },
  ];
  for (const action of bad) assert.equal(validateAnswerCardShape({ ...base, actions: [action] }).valid, false, JSON.stringify(action).slice(0, 120));
});

test('row 18 lookup: holding -> insurer -> contacts and confirmed plan name; uin always null and the UIN never read; any missing link is null', async () => {
  const holding = { id: 'h1', householdId: 'hh1', policyProfileId: 'pp1' };
  const repo = {
    async getHolding({ holdingId }) { return holdingId === 'h1' ? holding : null; },
    async confirmedNames() { return new Map([['h1', { insurerName: 'Synthetic Insurer', productName: PLAN }]]); },
    async confirmedUin() { throw new Error('the UIN must never be read for the contact card'); },
  };
  const contactsFor = async id => (id === 'ins-star' ? INSURERS.star.contacts : []);
  const lookup = createHoldingContactLookup({ holdingRepository: repo, insurerOf: async () => 'ins-star', insurerContacts: { contactsFor } });
  assert.deepEqual(await lookup.forHolding({ householdId: 'hh1', holdingId: 'h1' }), { contacts: INSURERS.star.contacts, planName: PLAN, uin: null });
  assert.equal(await lookup.forHolding({ householdId: 'hh1', holdingId: 'h2' }), null, 'no holding');
  const noInsurer = createHoldingContactLookup({ holdingRepository: repo, insurerOf: async () => null, insurerContacts: { contactsFor } });
  assert.equal(await noInsurer.forHolding({ householdId: 'hh1', holdingId: 'h1' }), null, 'no insurer id: never fetched');
  const empty = createHoldingContactLookup({ holdingRepository: repo, insurerOf: async () => 'ins-none', insurerContacts: { contactsFor } });
  assert.equal(await empty.forHolding({ householdId: 'hh1', holdingId: 'h1' }), null, 'no contacts');
});
