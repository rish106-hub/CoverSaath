import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveMembers } from '../src/features/household-reasoning/index.js';

// Member resolver (T3.1): pure, synthetic household only (family-eval-v1: Ravi Verma self, Asha spouse, Kabir son, Sunita mother).
// The V08 sweep reads the gitignored question set from V08_GT (or scripts/live-run/v08-ground-truth.json); when that file is absent
// (CI, a fresh worktree) the sweep skips with a reason instead of passing silently.

const FAMILY = [
  { id: 'm1', relation: 'self', names: ['Ravi Verma'] },
  { id: 'm2', relation: 'spouse', names: ['Asha Verma'] },
  { id: 'm3', relation: 'son', names: ['Kabir Verma', 'Kabu'] },
  { id: 'm4', relation: 'mother', names: ['Sunita Verma'] },
];
const TWO_SONS = [...FAMILY, { id: 'm5', relation: 'son', names: ['Arjun Verma'] }];
const ids = (text, members = FAMILY) => resolveMembers(text, members).hits.map(hit => hit.memberId);
const only = (text, memberId, matchedBy, members = FAMILY) => {
  const result = resolveMembers(text, members);
  assert.deepEqual(result.hits.map(hit => hit.memberId), [memberId], text);
  assert.equal(result.hits[0].matchedBy, matchedBy, text);
  assert.equal(result.ambiguous, false, text);
};

test('spouse words resolve to the spouse by relation word', () => {
  for (const text of ['my wife', 'biwi', 'patni', 'husband', 'pati', 'missus', 'wifey', "my wife's diabetes", 'biwi ka BP cover hai?']) only(text, 'm2', 'relation_word');
});

test('mother words resolve to the mother', () => {
  for (const text of ['mum', 'mom', 'mummy', 'maa', 'amma', 'ammi', 'mataji', 'mother', 'mummy ka diabetes kab se cover hai?']) only(text, 'm4', 'relation_word');
});

test('father words on a household with no father give a relation hit with no member', () => {
  for (const text of ['papa', 'dad', 'pitaji', 'abbu', 'father']) {
    const result = resolveMembers(text, FAMILY);
    assert.deepEqual(result.hits, [{ memberId: null, relation: 'father', matchedBy: 'relation_word' }], text);
    assert.equal(result.ambiguous, false, text);
  }
});

test('son words resolve to the son; a bare address "beta" does not', () => {
  for (const text of ['my son', 'mera beta', 'beta ka', 'my beta', 'beta ki knee surgery', 'is my son covered']) only(text, 'm3', 'relation_word');
  assert.deepEqual(ids('beta, tell me if cataract is covered'), []);
  assert.deepEqual(ids('beta'), []);
});

test('first names resolve case-insensitively with a possessive; an alias is matchedBy alias', () => {
  only('Asha', 'm2', 'name');
  only("Sunita's", 'm4', 'name');
  only('kabir', 'm3', 'name');
  only('KABIR ki knee', 'm3', 'name');
  only('Sunita Verma diabetes', 'm4', 'name');
  only('Kabu ka dental', 'm3', 'alias');
});

test('words that must never resolve a member', () => {
  for (const text of ['Tell me if cataract is covered', 'is my policy active', 'mera claim', 'apna sum insured', 'ma', 'bhai, room rent?', 'baba', 'me', 'myself', 'mere liye']) {
    assert.deepEqual(resolveMembers(text, FAMILY).hits, [], text);
  }
});

test('a relation word right after an adding verb is a new person, not a member', () => {
  for (const text of ['Can I add my brother to the policy?', 'add wife', 'include my mother']) assert.deepEqual(resolveMembers(text, FAMILY).hits, [], text);
  only('add Kabir to the policy', 'm3', 'name');
});

test('mother-in-law and saas are in_law, never mother; mama is nobody', () => {
  for (const text of ['my mother-in-law', 'saas', 'sasur ji', 'mother in law cover']) {
    const result = resolveMembers(text, FAMILY);
    assert.deepEqual(result.hits.map(hit => hit.relation), ['in_law'], text);
    assert.deepEqual(result.hits.map(hit => hit.memberId), [null], text);
  }
  assert.deepEqual(resolveMembers('mama ka policy', FAMILY).hits, []);
  assert.deepEqual(resolveMembers('mama', FAMILY).hits, []);
});

test('"asha" the Hindi word is no hit unless a possessive, "for" or a capital marks the name', () => {
  assert.deepEqual(resolveMembers('asha hai ki cover hoga', FAMILY).hits, []);
  assert.equal(resolveMembers('asha hai ki cover hoga', FAMILY).tokenised, 'asha hai ki cover hoga');
  for (const text of ['asha ka BP', 'asha ki knee', "asha's BP", 'for asha', 'Asha has BP, covered?']) only(text, 'm2', 'name');
});

test('self comes only from the owner name, never from pronouns', () => {
  only('is Ravi covered', 'm1', 'name');
  for (const text of ['me', 'my', 'mera', 'is my cataract covered']) assert.deepEqual(ids(text), [], text);
});

test('two sons: the relation word is ambiguous and picks nobody; a name picks one', () => {
  const asked = resolveMembers("my son's knee", TWO_SONS);
  assert.equal(asked.ambiguous, true);
  assert.deepEqual(asked.hits.map(hit => hit.memberId), [null]);
  const named = resolveMembers("Kabir's knee", TWO_SONS);
  assert.equal(named.ambiguous, false);
  assert.deepEqual(named.hits.map(hit => hit.memberId), ['m3']);
  const both = resolveMembers('my son Kabir knee', TWO_SONS);
  assert.equal(both.ambiguous, false);
  assert.deepEqual(both.hits.map(hit => hit.memberId), ['m3']);
});

test('parents and group words never guess one member', () => {
  for (const text of ['my parent', 'parents', 'maa baap ka cover']) {
    const result = resolveMembers(text, FAMILY);
    assert.equal(result.ambiguous, true, text);
    assert.equal(result.hits.filter(hit => hit.memberId !== null).length, 0, text);
  }
  const both = resolveMembers('mummy papa dono', FAMILY);
  assert.deepEqual(both.hits.map(hit => hit.relation).sort(), ['father', 'mother']);
  assert.equal(both.hits.filter(hit => hit.memberId !== null).length, 1);
});

test('tokenised swaps names for relation placeholders and keeps relation words', () => {
  assert.equal(resolveMembers("is Sunita's diabetes covered", FAMILY).tokenised, "is [member:mother]'s diabetes covered");
  const pair = resolveMembers('Asha and Kabir', FAMILY);
  assert.equal(pair.tokenised, '[member:spouse] and [member:son]');
  assert.deepEqual(pair.replaced, [{ token: '[member:spouse]', original: 'Asha' }, { token: '[member:son]', original: 'Kabir' }]);
  assert.equal(resolveMembers('my wife and mummy', FAMILY).tokenised, 'my wife and mummy');
  assert.equal(resolveMembers('is Priya covered', FAMILY).tokenised, 'is Priya covered');
});

test('tokenised holds no member name or alias', () => {
  const message = "Ravi Verma asks: Asha ka BP, Kabir's knee, Kabu ka dental, is Sunita Verma diabetes covered, kabir and Arjun?";
  const { tokenised } = resolveMembers(message, TWO_SONS);
  const lowered = tokenised.toLowerCase();
  for (const name of ['ravi', 'asha', 'kabir', 'kabu', 'sunita', 'arjun', 'verma']) assert.ok(!lowered.includes(name), `${name} in ${tokenised}`);
});

test('hostile input is safe: non-string message, no members, regex characters in a name', () => {
  assert.deepEqual(resolveMembers(undefined, FAMILY), { hits: [], ambiguous: false, tokenised: '', replaced: [] });
  assert.deepEqual(resolveMembers('my wife', []).hits, [{ memberId: null, relation: 'spouse', matchedBy: 'relation_word' }]);
  const odd = [{ id: 'x1', relation: 'other', names: ['A.(B)*', 'x+'] }];
  assert.deepEqual(resolveMembers('what about A.(B)* here', odd).hits.map(hit => hit.memberId), ['x1']);
});

test('V08 sweep: the resolver fires on none of the ground-truth questions', t => {
  const path = process.env.V08_GT || fileURLToPath(new URL('../scripts/live-run/v08-ground-truth.json', import.meta.url));
  if (!existsSync(path)) { t.skip('v08-ground-truth.json is gitignored and absent here; set V08_GT to run the sweep'); return; }
  const questions = JSON.parse(readFileSync(path, 'utf8')).map(item => item.question);
  assert.equal(questions.length, 504);
  const offenders = questions.filter(question => { const result = resolveMembers(question, FAMILY); return result.hits.length > 0 || result.ambiguous; });
  assert.equal(offenders.length, 0, `resolver fired on: ${JSON.stringify(offenders)}`);
});
