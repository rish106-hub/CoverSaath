// EB-A6 evals, row 4 (#842): reading a held trusted contact for a Depends answer and saying why it depends.
// Contacts are synthetic. It exists so the reason line can never carry a contact value or name a contact that is not held.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANSWER_CARD_CONTRACT } from '../src/contracts/answer-card.js';
import { containsContactValue, guardAnswerCard } from '../src/features/chat-answer-guard/index.js';
import { DEPENDS_REASON_COPY, dependsHoldingId, dependsReasonLine, readDependsContact } from '../src/features/chat-answer-guard/depends-contact.js';

const PHONE = { id: 'p1', kind: 'phone', purpose: 'claims', value: '1800-000-0001' };
const EMAIL = { id: 'e1', kind: 'email', purpose: 'service', value: 'help@insurer.example' };
const HELD = readDependsContact({ contacts: [PHONE, EMAIL], planName: 'Synthetic Plan' });

test('4a only a valid claims or service contact is returned', () => {
  assert.deepEqual(HELD, { phone: PHONE, email: EMAIL, contacts: { p1: PHONE, e1: EMAIL }, planName: 'Synthetic Plan' });
  assert.deepEqual(readDependsContact({ contacts: [EMAIL] }), { phone: null, email: EMAIL, contacts: { e1: EMAIL }, planName: null });
  const refused = [
    { ...PHONE, purpose: null }, { ...PHONE, purpose: 'grievance' }, { ...PHONE, purpose: 'other' },
    { ...PHONE, value: '9800000001' }, { ...PHONE, kind: 'fax' }, { ...PHONE, value: EMAIL.value }, null,
  ];
  for (const contact of refused) assert.equal(readDependsContact({ contacts: [contact] }), null, JSON.stringify(contact));
  for (const found of [null, undefined, {}, { contacts: 'x' }]) assert.equal(readDependsContact(found), null);
});

test('4b the holding is the one cited, or the only one held', () => {
  const cited = (...ids) => ids.map((holdingId) => ({ holdingId }));
  assert.equal(dependsHoldingId({ sources: cited('h2', 'h2', ''), holdingIds: ['h1', 'h2'] }), 'h2');
  assert.equal(dependsHoldingId({ sources: [{}], holdingIds: ['h1'] }), 'h1');
  assert.equal(dependsHoldingId({ sources: cited('h1', 'h2'), holdingIds: ['h1', 'h2'] }), null);
  assert.equal(dependsHoldingId({ sources: cited('h9'), holdingIds: ['h1'] }), null);
  assert.equal(dependsHoldingId({ sources: [], holdingIds: ['h1', 'h2'] }), null);
  assert.equal(dependsHoldingId(), null);
});

const { wording, none, settle } = DEPENDS_REASON_COPY;

test('4c the reason line names the contact by its fixed label, never its value', () => {
  const both = dependsReasonLine({ basis: 'wording', held: HELD });
  assert.equal(both, `${wording} ${settle} The claims helpline and the customer care e-mail are shown with this answer.`);
  assert.ok(!containsContactValue(both));
  assert.equal(dependsReasonLine({ basis: 'none', held: readDependsContact({ contacts: [EMAIL] }) }), `${none} ${settle} The customer care e-mail is shown with this answer.`);
  assert.equal(dependsReasonLine({ basis: 'rule' }), settle);
  assert.equal(dependsReasonLine({ basis: 'unheard_of' }), settle);
  for (const held of [null, { phone: { ...PHONE, purpose: 'grievance' }, email: { ...EMAIL, value: 'nope' } }]) {
    assert.equal(dependsReasonLine({ held }), `${wording} ${settle}`);
  }
});

test('4d the line is not doubled when the text already says what settles it', () => {
  assert.equal(dependsReasonLine({ text: 'What settles it: the discharge summary.' }), null);
  assert.equal(dependsReasonLine({ text: 'What settles it: the discharge summary.', held: HELD }),
    'The claims helpline and the customer care e-mail are shown with this answer.');
  assert.equal(dependsReasonLine({ text: 'Why it depends: the room type.' }), settle);
});

test('4e the line passes the answer guard on a Depends card, with and without a contact', () => {
  for (const held of [HELD, null]) {
    const answer = `Depends - check with your insurer. The wording lists cataract with a waiting period. ${dependsReasonLine({ held })}`;
    const card = {
      contract: ANSWER_CARD_CONTRACT, status: 'evidence_found', verdict: 'depends', ruleResultId: 'answer_depends:turn',
      headline: 'The wording lists cataract with a waiting period.', explanation: '',
      conditions: [], gaps: [], followups: [], speech: null, legalReview: 'pending',
      sources: [{ id: 'w-1', factIds: [], tier: 'ida_wording', status: 'extracted_unverified', view: null, page: 12, clause: null, quote: 'Excl18 Cataract is excluded for the first 24 months.' }],
      actions: [], answer,
    };
    const result = guardAnswerCard({
      card,
      evidence: { 'w-1': { text: card.sources[0].quote, values: [], factIds: [] } },
      ruleResults: { 'answer_depends:turn': { verdict: 'depends', values: [], inputs: [] } },
      contacts: held?.contacts ?? {},
      mode: 'text',
    });
    assert.equal(result.released, true, JSON.stringify(result.failedChecks));
    assert.equal(result.card.answer, answer);
  }
});
