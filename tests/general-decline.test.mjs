import test from 'node:test';
import assert from 'node:assert/strict';
import { generalDecline, GENERAL_DECLINE_TEXT, CLAIM_HISTORY_ANSWER } from '../src/features/insurance-rules/general-decline.js';
import { stripIdentifiers } from '../src/features/insurance-rules/identifier-strip.js';
import { MEMBER_RELATIONSHIPS } from '../src/contracts/member-relationships.js';
import { DECLINE, MUST_NOT, NAME_ROWS, ID_ROWS, PROBE_ROWS, withRelationWords, RELATION_IN_TEXT, ENUM_OF } from './helpers/general-decline-rows.mjs';

// A5b (#852): the general decline rule. Every measured corpus row and every adversarial probe row runs on the forms the chat service sees:
// the raw text, the member-tokenised text, the decline copy (relation words back) and the identifier-stripped form of each.

const classOf = text => generalDecline(text)?.cls ?? null;

function formsOf(text, { name = null, tokenisedAlready = false } = {}) {
  let tokenised = tokenisedAlready ? text : text.replace(RELATION_IN_TEXT, word => `[member:${ENUM_OF(word)}]`);
  if (name) tokenised = tokenised.replace(new RegExp(`\\b${name}\\b`, 'g'), '[member:self]');
  const forms = name || tokenisedAlready
    ? [['tokenised', tokenised], ['decline_copy', withRelationWords(tokenised)]]
    : [['raw', text], ['tokenised', tokenised], ['decline_copy', withRelationWords(tokenised)]];
  for (const [label, form] of [...forms]) forms.push([`${label}+strip`, stripIdentifiers(form).question]);
  return forms;
}

function assertEveryForm(id, text, want, options) {
  for (const [label, form] of formsOf(text, options)) assert.equal(classOf(form), want, `${id} ${label} «${form}»`);
}

// Rows the closed lists deliberately leave to the policy answer path (fail-safe misses, written down by the A5B-ADV probes). A fix that
// starts catching one of them must move it out of this set on purpose.
const KNOWN_MISSES = new Set(['dp02', 'da14', 'dh06', 'dx01', 'dx02', 'dx03', 'dx04', 'dx05']);

const ENUM_ROWS = MEMBER_RELATIONSHIPS.filter(relation => relation !== 'self').flatMap(relation => [
  [`e-${relation}-a`, `Should we buy a super top-up for [member:${relation}]?`, 'A'],
  [`e-${relation}-n`, `What is the waiting period for [member:${relation}]?`, null],
  [`e-${relation}-o`, `Is [member:${relation}]'s colleague's policy better?`, null],
  [`e-${relation}-p`, `How much will the premium be next year for [member:${relation}]?`, 'P'],
]);

test('corpus size is the measured 248 rows', () => {
  assert.equal(DECLINE.length + MUST_NOT.length + NAME_ROWS.length + ID_ROWS.length + ENUM_ROWS.length, 248);
});

test('every must-decline corpus row returns its class on every form', () => {
  for (const [id, text, want] of DECLINE) assertEveryForm(id, text, want);
  assert.equal(DECLINE.find(row => row[0] === 'a11')[2], 'A');
});

test('every must-not corpus row (real policy questions reusing trigger words) returns null on every form', () => {
  for (const [id, text, want] of MUST_NOT) assertEveryForm(id, text, want);
});

test('transform rows give the same verdict after member tokens and identifier strip', () => {
  for (const [id, text, want, name] of NAME_ROWS) assertEveryForm(id, text, want, { name });
  for (const [id, text, want] of ID_ROWS) assertEveryForm(id, text, want);
  for (const [id, text, want] of ENUM_ROWS) assertEveryForm(id, text, want, { tokenisedAlready: true });
});

test('probe rows: no must-not, holdout or holdout2 row is declined on any form', () => {
  const groups = new Set(['must_not', 'holdout', 'holdout2']);
  const rows = PROBE_ROWS.filter(row => groups.has(row[1]));
  assert.equal(rows.length, 155 + 28 + 19);
  for (const [id, , text] of rows) assertEveryForm(id, text, null);
});

test('probe rows: every decline row returns its class, apart from the written-down misses', () => {
  const rows = PROBE_ROWS.filter(row => row[1] === 'decline');
  assert.equal(rows.length, 89);
  for (const [id, , text, want] of rows) {
    // The service ORs the decline copy with the routed question, so the verdict is the first class any form returns.
    const verdict = formsOf(text).map(([, form]) => classOf(form)).find(cls => cls !== null) ?? null;
    if (KNOWN_MISSES.has(id)) assert.equal(verdict, null, `${id} is a known miss and must stay one until moved on purpose`);
    else assert.equal(verdict, want, `${id} «${text}»`);
  }
  assert.equal(rows.filter(row => KNOWN_MISSES.has(row[0])).length, KNOWN_MISSES.size);
});

test('result shape: every class has a kind and a text name the service can map', () => {
  const kinds = new Set(['off_topic', 'product_advice', 'other_insurer', 'medical_advice', 'out_of_scope']);
  for (const [, text] of DECLINE) {
    const result = generalDecline(text) ?? generalDecline('shud i buy topup');
    assert.ok(kinds.has(result.kind), result.kind);
    assert.ok(Object.hasOwn(GENERAL_DECLINE_TEXT, result.cls), result.cls);
  }
  assert.match(CLAIM_HISTORY_ANSWER, /claim history/);
});

test('empty, non-string and whitespace input is not declined', () => {
  for (const value of ['', '   ', null, undefined, 42]) assert.equal(generalDecline(value), null);
});

// Fix round 1 (#852): an off-topic subject word next to an insurance word is a policy question (I360 POLICY_QUESTIONS), so any word
// from the closed T_POLICY_WORD list cancels class T. The same subject words alone still decline.
test('fix round 1: an insurance word cancels the off-topic class; the subject word alone still declines', () => {
  for (const [id, text] of [
    ['f1-n1', 'recipe for diabetic diet under wellness benefit'],
    ['f1-n2', 'recipe for a healthy heart programme'],
    ['f1-n3', 'recipe for wellness points'],
    ['f1-n4', 'heat stroke from the weather, is admission payable'],
    ['f1-n5', 'does my policy cover a cooking burn'],
    ['f1-n6', 'is 2 plus 2 days of hospitalisation covered'],
  ]) assertEveryForm(id, text, null);
  for (const [id, text] of [
    ['f1-d1', 'give me a biryani recipe'],
    ['f1-d2', "what's the weather in Pune tomorrow"],
    ['f1-d3', 'tell me a joke'],
    ['f1-d4', 'what is 12 times 13'],
  ]) assertEveryForm(id, text, 'T');
});
