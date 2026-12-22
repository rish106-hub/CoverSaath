import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { validateCatalogue } from '../src/contracts/question-catalogue.js';
import { GROUP_HEALTH_BUCKETS } from '../src/agents/group-health-agent.js';
import {
  CLAIM_CATALOGUE_V1, CLAIM_CATALOGUE_VERSION, CLAIM_HOLDING_QUESTIONS, QUESTION_CATALOGUE_VERSION, recordAnswer, recordHoldingAnswer,
} from '../src/features/question-planner/index.js';
import { CLAIM_INPUT_FACT_KEYS, POLICY_FACT_KEY_NAMES, getPolicyFactKey } from '../src/contracts/policy-facts.js';
import { PHRASED_FACT_KEYS, factAnswerPhrase } from '../src/features/insurance-rules/fact-answer-phrases.js';
import { createClaimQuestionsService } from '../src/backend/services/claim-questions-service.js';
import { handleHoldingClaimRoute } from '../src/server/routes/holding-claim-routes.js';

// Claim question catalogue, planner version check and the claim-answer service and route (#501 T2), with in-memory stand-ins for the
// repositories so the rows run without PostgreSQL. The stored-row proofs (sealing, erasure, readers) are in claim-answers-store.test.mjs.
// Synthetic data only.

const ids = items => items.map(item => item.id);
const GROUP_FIRST_FOUR = ['claim.group.ped_day_one', 'claim.group.maternity_day_one', 'claim.group.room_limit', 'claim.group.copay'];

// A holding row plus a memory-fact list. listCurrent mirrors the real filters (holding, key list, tier); insertFact replaces the slot.
function harness({ kind = 'group_health', kindSource = 'default', claimPrimary = null, grant = 'grant-1', otherKinds = [], facts = [], listLimit = Infinity } = {}) {
  const state = { kind, kindSource, claimPrimary, facts: [...facts], inserted: [], kindCalls: [], primaryCalls: [], kindGrants: [], primaryGrants: [] };
  const holding = { id: 'holding-1', householdId: 'household-1' };
  const database = {
    async one(sql) {
      assert.match(sql, /FROM policy_holdings WHERE id = \?/);
      return { kind: state.kind, kind_source: state.kindSource, claim_primary: state.claimPrimary };
    },
    async many(sql) {
      assert.match(sql, /FROM policy_holdings WHERE household_id = \?/);
      return [{ kind: state.kind }, ...otherKinds.map(other => ({ kind: other }))];
    },
  };
  const memoryFacts = {
    async listCurrent({ holdingId = null, factKeys = null, tier = null }) {
      // Same filters and order as the repository (fact_key first), cut at listLimit like its LIST_LIMIT.
      const hits = state.facts.filter(f => (holdingId === null || f.holdingId === holdingId) && (factKeys === null || factKeys.includes(f.factKey)) && (tier === null || f.tier === tier))
        .sort((x, y) => (x.factKey < y.factKey ? -1 : x.factKey > y.factKey ? 1 : 0));
      return { facts: hits.slice(0, listLimit), truncated: hits.length > listLimit };
    },
    async insertFact(input) {
      state.inserted.push(input);
      state.facts = state.facts.filter(f => !(f.factKey === input.factKey && f.scopeKey === input.scopeKey && f.holdingId === input.holdingId && f.tier === input.tier));
      state.facts.push({ holdingId: input.holdingId, factKey: input.factKey, scopeKey: input.scopeKey, tier: input.tier, status: input.status, value: input.value, memberId: input.memberId });
      return { written: true };
    },
  };
  const policyHoldings = {
    async setKind({ kind: next, consentGrantId }) { state.kindGrants.push(consentGrantId); state.kindCalls.push(next); state.kind = next; state.kindSource = 'owner'; if (next !== 'govt_scheme') state.claimPrimary = null; },
    async setPrimary({ primary, consentGrantId }) { state.primaryGrants.push(consentGrantId); state.primaryCalls.push(primary); state.claimPrimary = primary; },
  };
  const grantLookups = [];
  const service = createClaimQuestionsService({ database, memoryFacts, policyHoldings, clock: () => new Date('2026-12-07T00:00:00Z'), findGrant: async (_db, query) => { grantLookups.push(query); return grant; } });
  const ask = async () => (await service.questions({ holding, adultId: 'adult-1' })).questions.map(entry => entry.questionId);
  const tap = (questionId, optionIds, extra = {}) => service.answer({ holding, adultId: 'adult-1', body: { questionId, optionIds, catalogueVersion: CLAIM_CATALOGUE_VERSION, ...extra } });
  return { state, holding, service, ask, tap, grantLookups };
}

// (a) and (b)
test('claim catalogue v1 passes the catalogue validator', () => {
  assert.deepEqual(validateCatalogue(CLAIM_CATALOGUE_V1), []);
  assert.equal(CLAIM_CATALOGUE_VERSION, 'claim-catalogue/v1');
});

test('every claim item sits in scope claim, a group-health bucket, the strip phase and the right member scope', () => {
  const buckets = new Set(GROUP_HEALTH_BUCKETS.map(bucket => bucket.key));
  const household = new Set(['claim.priority', 'claim.cash_comfort', 'claim.group.exit']);
  for (const item of CLAIM_CATALOGUE_V1) {
    assert.equal(item.slot.scopeKey, 'claim', item.id);
    assert.ok(buckets.has(item.bucket), `${item.id}: ${item.bucket}`);
    assert.equal(item.phase, 'strip', item.id);
    assert.equal(item.slot.memberScope, household.has(item.id) ? 'household' : 'policy', item.id);
    assert.ok(item.groupFact && item.kinds.length > 0, item.id);
    assert.ok(CLAIM_INPUT_FACT_KEYS.includes(item.slot.factKey), `${item.id} writes a claim key`);
    const options = item.input.options.filter(option => option.id !== 'not_sure');
    assert.ok(options.length <= 5, item.id);
    if (item.input.kind === 'single_choice') for (const option of options) assert.match(option.id, /^(inr_\d+|pct_\d+(_si)?|months_\d+|not_covered|most|half|little|none|money|hassle|future|no_plan)$/, `${item.id}: ${option.id}`);
  }
  // Followups: G1 and G2 open their band on no; G3, G4 and G5 open theirs on yes.
  const triggerOf = id => Object.keys(CLAIM_CATALOGUE_V1.find(item => item.id === id).followups);
  assert.deepEqual(['claim.group.ped_day_one', 'claim.group.maternity_day_one'].map(triggerOf), [['no'], ['no']]);
  assert.deepEqual(['claim.group.room_limit', 'claim.group.copay', 'claim.used_this_year'].map(triggerOf), [['yes'], ['yes'], ['yes']]);
});

test('the 16 claim input keys are registry household declarations and the product terms are append-only additions', () => {
  assert.equal(CLAIM_INPUT_FACT_KEYS.length, 16);
  assert.equal(Object.isFrozen(CLAIM_INPUT_FACT_KEYS), true);
  for (const key of CLAIM_INPUT_FACT_KEYS) assert.equal(getPolicyFactKey(key).factClass, 'household_declaration', key);
  for (const key of ['ncb_on_claim', 'ncb_reduction_percent', 'room_rent_proportional']) assert.equal(getPolicyFactKey(key).factClass, 'product_term', key);
  assert.equal(POLICY_FACT_KEY_NAMES.indexOf('claim_cashless_here'), 90);
});

// (c)
test('a group holding with no readings is shown G1 to G4; a retail holding is not; a copay reading hides G4', async () => {
  const group = harness({ kind: 'group_health' });
  const shown = await group.ask();
  for (const id of GROUP_FIRST_FOUR) assert.ok(shown.includes(id), id);
  assert.ok(shown.includes('claim.cover_kind'), 'the kind is still the code default');

  const retail = harness({ kind: 'retail_health', kindSource: 'owner' });
  const retailShown = await retail.ask();
  for (const id of GROUP_FIRST_FOUR) assert.equal(retailShown.includes(id), false, id);
  assert.equal(retailShown.includes('claim.cover_kind'), false, 'an owner-set kind is not asked again');
  assert.ok(retailShown.includes('claim.cb_amount'));

  const read = harness({ kind: 'group_health', facts: [{ holdingId: 'holding-1', factKey: 'copay_percent', scopeKey: '', tier: 'own_pdf', status: 'extracted_unverified', value: { bp: 1000 } }] });
  const readShown = await read.ask();
  assert.equal(readShown.includes('claim.group.copay'), false);
  for (const id of GROUP_FIRST_FOUR.filter(id => id !== 'claim.group.copay')) assert.ok(readShown.includes(id), id);

  // A conflicting reading counts as absent, so the tap is still asked.
  const conflicting = harness({ kind: 'group_health', facts: [{ holdingId: 'holding-1', factKey: 'copay_percent', scopeKey: '', tier: 'own_pdf', status: 'conflicting', value: null }] });
  assert.ok((await conflicting.ask()).includes('claim.group.copay'));
});

test('questions by kind: top-up, government scheme and an unclaimable kind', async () => {
  const topUp = await harness({ kind: 'top_up', kindSource: 'owner' }).ask();
  assert.ok(topUp.includes('claim.top_up_deductible') && topUp.includes('claim.cb_amount') && topUp.includes('claim.used_this_year'));
  const govt = await harness({ kind: 'govt_scheme', kindSource: 'owner' }).ask();
  assert.ok(govt.includes('claim.govt_primary') && govt.includes('claim.used_this_year'));
  assert.equal(govt.includes('claim.cb_amount') || govt.includes('claim.top_up_deductible') || govt.some(id => id.startsWith('claim.group.')), false);
  const other = await harness({ kind: 'critical_illness' }).ask();
  assert.deepEqual(other, ['claim.cover_kind'], 'no claim route for this kind: only the kind question');
});

test('household questions: exit only with a group holding; priority and cash comfort for any claim cover', async () => {
  const retail = await harness({ kind: 'retail_health', kindSource: 'owner' }).ask();
  assert.ok(retail.includes('claim.priority') && retail.includes('claim.cash_comfort'));
  assert.equal(retail.includes('claim.group.exit'), false);
  const withGroup = await harness({ kind: 'retail_health', kindSource: 'owner', otherKinds: ['group_health'] }).ask();
  assert.ok(withGroup.includes('claim.group.exit'));
});

// (d)
test('a band appears only after its trigger answer, and leaves the plan once answered', async () => {
  const w = harness({ kind: 'group_health' });
  assert.equal((await w.ask()).includes('claim.group.ped_wait_band'), false);
  const yes = await w.tap('claim.group.ped_day_one', ['yes']);
  assert.deepEqual([yes.stored, yes.followupsActivated], [true, []]);
  assert.equal((await w.ask()).includes('claim.group.ped_wait_band'), false, 'yes: no band');
  const no = await w.tap('claim.group.ped_day_one', ['no']);
  assert.deepEqual(no.followupsActivated, ['claim.group.ped_wait_band']);
  const after = await w.ask();
  assert.ok(after.includes('claim.group.ped_wait_band'));
  assert.equal(after.includes('claim.group.ped_day_one'), false, 'the answered trigger leaves the plan');
  await w.tap('claim.group.ped_wait_band', ['months_24']);
  assert.equal((await w.ask()).includes('claim.group.ped_wait_band'), false);

  // G3 and G5 open on yes, not on no.
  await w.tap('claim.group.room_limit', ['no']);
  assert.equal((await w.ask()).includes('claim.group.room_cap_band'), false);
  await w.tap('claim.group.room_limit', ['yes']);
  assert.ok((await w.ask()).includes('claim.group.room_cap_band'));
  await w.tap('claim.used_this_year', ['yes']);
  assert.ok((await w.ask()).includes('claim.si_left_band'));
});

test('a band is hidden once a reading of its term arrives', async () => {
  const w = harness({ kind: 'group_health' });
  await w.tap('claim.group.maternity_day_one', ['no']);
  assert.ok((await w.ask()).includes('claim.group.maternity_wait_band'));
  w.state.facts.push({ holdingId: 'holding-1', factKey: 'waiting_maternity', scopeKey: '', tier: 'ida_wording', status: 'reviewed_reference', value: { days: 270 } });
  assert.equal((await w.ask()).includes('claim.group.maternity_wait_band'), false);
});

test('a household answer is written with no holding id and counts as answered for every holding', async () => {
  const w = harness({ kind: 'retail_health', kindSource: 'owner' });
  await w.tap('claim.cash_comfort', ['inr_200000']);
  const [row] = w.state.inserted;
  assert.deepEqual([row.holdingId, row.memberScope, row.memberId, row.scopeKey, row.factKey, row.value, row.tier, row.status],
    [null, 'household', null, 'claim', 'claim_cash_comfort', 'inr_200000', 'user_declaration', 'user_confirmed']);
  assert.equal((await w.ask()).includes('claim.cash_comfort'), false);
  await w.tap('claim.cb_amount', ['inr_100000']);
  assert.equal(w.state.inserted[1].holdingId, 'holding-1');
  assert.equal(w.state.inserted[1].memberScope, 'policy');
  // A bool key stores a boolean.
  await w.tap('claim.used_this_year', ['no']);
  assert.equal(w.state.inserted[2].value, false);
});

// #534 m2: a household with many holdings has more per-cover answers than the list limit; its household answers must still be read.
const perCoverRows = n => Array.from({ length: n }, (_, i) => ({ holdingId: `holding-other-${i}`, factKey: 'claim_ped_day_one', scopeKey: 'claim', tier: 'user_declaration', status: 'user_confirmed', value: 'yes' }));
const householdRow = (factKey, value) => ({ holdingId: null, factKey, scopeKey: 'claim', tier: 'user_declaration', status: 'user_confirmed', value });

test('#534 m2: 201 per-cover answers on other holdings do not hide an answered household question', async () => {
  const w = harness({ kind: 'retail_health', kindSource: 'owner', listLimit: 200, facts: [...perCoverRows(201), householdRow('claim_priority', 'cashless_first')] });
  const offered = await w.ask();
  assert.equal(offered.includes('claim.priority'), false, 'answered household question is re-offered');
  assert.ok(offered.includes('claim.cash_comfort'), 'an unanswered household question must still be offered');
});

test('#534 m2: a cut-short household answer list fails closed (household questions not offered)', async () => {
  const w = harness({ kind: 'retail_health', kindSource: 'owner', listLimit: 1, facts: [householdRow('claim_cash_comfort', 'inr_200000'), householdRow('claim_priority', 'cashless_first')] });
  const offered = await w.ask();
  assert.equal(offered.includes('claim.priority'), false);
  assert.equal(offered.includes('claim.cash_comfort'), false);
});

// (e)
test('recordAnswer refuses the v1 version for a claim item, and the v1 intake catalogue still accepts v1', () => {
  const claim = { questionId: 'claim.group.copay', optionIds: ['yes'], catalogue: CLAIM_CATALOGUE_V1, expectedVersion: CLAIM_CATALOGUE_VERSION };
  assert.throws(() => recordAnswer({ ...claim, catalogueVersion: QUESTION_CATALOGUE_VERSION }), { code: 'QUESTION_ANSWER_INVALID', statusCode: 400 });
  assert.equal(recordAnswer({ ...claim, catalogueVersion: CLAIM_CATALOGUE_VERSION }).factKey, 'claim_copay_applies');
  assert.equal(recordAnswer({ questionId: 'purchase.channel', optionIds: ['online'], catalogueVersion: QUESTION_CATALOGUE_VERSION }).factKey, 'purchase_channel');
  assert.throws(() => recordAnswer({ questionId: 'purchase.channel', optionIds: ['online'], catalogueVersion: CLAIM_CATALOGUE_VERSION }), { code: 'QUESTION_ANSWER_INVALID' });
  // The claim item is not in the v1 intake catalogue.
  assert.throws(() => recordAnswer({ questionId: 'claim.group.copay', optionIds: ['yes'], catalogueVersion: QUESTION_CATALOGUE_VERSION }), { code: 'QUESTION_ANSWER_INVALID' });
});

// (f)
test('recordHoldingAnswer refuses each invalid body and returns the value to store', () => {
  const ok = { questionId: 'claim.cover_kind', optionIds: ['group_health'], catalogueVersion: CLAIM_CATALOGUE_VERSION };
  assert.deepEqual({ ...recordHoldingAnswer(ok) }, { questionId: 'claim.cover_kind', value: 'group_health' });
  assert.deepEqual({ ...recordHoldingAnswer({ ...ok, optionIds: ['not_sure'] }) }, { questionId: 'claim.cover_kind', value: null });
  assert.equal(recordHoldingAnswer({ questionId: 'claim.govt_primary', optionIds: ['yes'], catalogueVersion: CLAIM_CATALOGUE_VERSION }).value, true);
  assert.equal(recordHoldingAnswer({ questionId: 'claim.govt_primary', optionIds: ['no'], catalogueVersion: CLAIM_CATALOGUE_VERSION }).value, false);
  assert.deepEqual(ids(CLAIM_HOLDING_QUESTIONS), ['claim.cover_kind', 'claim.govt_primary']);
  for (const bad of [
    { ...ok, catalogueVersion: QUESTION_CATALOGUE_VERSION },
    { ...ok, catalogueVersion: undefined },
    { ...ok, questionId: 'claim.nothing' },
    { ...ok, memberId: 'member-1' },
    { ...ok, memberId: '' },
    { ...ok, optionIds: [] },
    { ...ok, optionIds: undefined },
    { ...ok, optionIds: 'group_health' },
    { ...ok, optionIds: ['group_health', 'top_up'] },
    { ...ok, optionIds: ['critical_illness'] },
    { ...ok, optionIds: ['yes'] },
    { questionId: 'claim.govt_primary', optionIds: ['retail_health'], catalogueVersion: CLAIM_CATALOGUE_VERSION },
  ]) {
    assert.throws(() => recordHoldingAnswer(bad), { code: 'QUESTION_ANSWER_INVALID', statusCode: 400 }, JSON.stringify(bad));
  }
});

test('answer refuses a member id, a wrong version and a bad body before any consent lookup or write', async () => {
  const w = harness();
  for (const body of [
    { questionId: 'claim.group.copay', optionIds: ['yes'], catalogueVersion: CLAIM_CATALOGUE_VERSION, memberId: 'member-1' },
    { questionId: 'claim.group.copay', optionIds: ['yes'], catalogueVersion: CLAIM_CATALOGUE_VERSION, memberId: 0 },
    { questionId: 'claim.group.copay', optionIds: ['yes'], catalogueVersion: CLAIM_CATALOGUE_VERSION, memberId: '' },
    { questionId: 'claim.group.copay', optionIds: ['yes'], catalogueVersion: QUESTION_CATALOGUE_VERSION },
    { questionId: 'claim.group.copay', optionIds: ['maybe'], catalogueVersion: CLAIM_CATALOGUE_VERSION },
    { questionId: 'claim.group.copay', optionIds: ['yes', 'no'], catalogueVersion: CLAIM_CATALOGUE_VERSION },
    { questionId: 'claim.cover_kind', optionIds: ['other'], catalogueVersion: CLAIM_CATALOGUE_VERSION },
  ]) {
    await assert.rejects(w.service.answer({ holding: w.holding, adultId: 'adult-1', body }), { code: 'QUESTION_ANSWER_INVALID', statusCode: 400 }, JSON.stringify(body));
  }
  await assert.rejects(w.service.answer({ holding: w.holding, adultId: 'adult-1', body: [] }), { code: 'INTAKE_REQUEST_INVALID' });
  assert.equal(w.grantLookups.length, 0);
  assert.equal(w.state.inserted.length + w.state.kindCalls.length + w.state.primaryCalls.length, 0);
});

// (g) service level: consent
test('no profile_intake grant: 403 CONSENT_REQUIRED for a memory item and for a holding item, and nothing is stored', async () => {
  const w = harness({ grant: null });
  await assert.rejects(w.tap('claim.group.copay', ['yes']), { code: 'CONSENT_REQUIRED', statusCode: 403 });
  await assert.rejects(w.tap('claim.cash_comfort', ['inr_50000']), { code: 'CONSENT_REQUIRED', statusCode: 403 });
  await assert.rejects(w.tap('claim.cover_kind', ['top_up']), { code: 'CONSENT_REQUIRED', statusCode: 403 });
  // govt_primary is offered on a government scheme only (R21 D3), so its consent check runs on one.
  const govt = harness({ grant: null, kind: 'govt_scheme', kindSource: 'owner' });
  await assert.rejects(govt.tap('claim.govt_primary', ['yes']), { code: 'CONSENT_REQUIRED', statusCode: 403 });
  assert.equal(govt.state.primaryCalls.length, 0);
  assert.equal(w.state.inserted.length + w.state.kindCalls.length + w.state.primaryCalls.length, 0);
  assert.equal(w.state.kindSource, 'default');
  // The lookup is the setup-scope grant of the acting adult, as for the intake taps.
  assert.equal(w.grantLookups[0].purpose, 'profile_intake');
  assert.equal(w.grantLookups[0].subjectAdultId, 'adult-1');
  assert.equal(w.grantLookups[0].householdId, 'household-1');
});

test('"not sure" stores nothing and needs no grant, for a memory item and a holding item', async () => {
  const w = harness({ grant: null });
  for (const questionId of ['claim.group.copay', 'claim.cash_comfort', 'claim.cover_kind']) {
    const result = await w.tap(questionId, ['not_sure']);
    assert.deepEqual([result.stored, result.status, result.followupsActivated], [false, 'unknown', []], questionId);
  }
  // govt_primary is offered on a government scheme only (R21 D3); there "not sure" stores nothing either.
  const govt = harness({ grant: null, kind: 'govt_scheme', kindSource: 'owner' });
  const unsure = await govt.tap('claim.govt_primary', ['not_sure']);
  assert.deepEqual([unsure.stored, unsure.status, unsure.followupsActivated], [false, 'unknown', []]);
  assert.equal(govt.state.primaryCalls.length + govt.grantLookups.length, 0);
  assert.equal(w.state.inserted.length + w.state.kindCalls.length + w.state.primaryCalls.length, 0);
  assert.equal(w.grantLookups.length, 0);
  assert.equal(w.state.kindSource, 'default', 'an unsure answer leaves the kind unconfirmed');
});

test('a cover kind answer writes the kind through the holding repository and the question is not asked again', async () => {
  const w = harness({ kind: 'retail_health' });
  assert.ok((await w.ask()).includes('claim.cover_kind'));
  const result = await w.tap('claim.cover_kind', ['group_health']);
  assert.deepEqual({ ...result }, { questionId: 'claim.cover_kind', status: 'user_confirmed', stored: true, followupsActivated: [] });
  assert.deepEqual(w.state.kindCalls, ['group_health']);
  assert.equal(w.state.inserted.length, 0, 'the kind is a holding column, not a memory fact');
  const after = await w.ask();
  assert.equal(after.includes('claim.cover_kind'), false);
  assert.ok(after.includes('claim.group.ped_day_one'));
});

// (h)
test('govt_primary: no stores false and the question is no longer offered; yes stores true', async () => {
  const w = harness({ kind: 'govt_scheme', kindSource: 'owner' });
  assert.ok((await w.ask()).includes('claim.govt_primary'));
  await w.tap('claim.govt_primary', ['no']);
  assert.deepEqual(w.state.primaryCalls, [false]);
  assert.equal(w.state.claimPrimary, false);
  assert.equal((await w.ask()).includes('claim.govt_primary'), false);
  const yes = harness({ kind: 'govt_scheme', kindSource: 'owner' });
  await yes.tap('claim.govt_primary', ['yes']);
  assert.deepEqual(yes.state.primaryCalls, [true]);
});

test('the answer response carries only ids and booleans, never the picked value', async () => {
  const w = harness({ kind: 'retail_health', kindSource: 'owner' });
  const result = await w.tap('claim.cash_comfort', ['inr_200000']);
  assert.deepEqual(Object.keys(result).sort(), ['followupsActivated', 'questionId', 'status', 'stored']);
  assert.equal(JSON.stringify(result).includes('inr_200000'), false);
});

test('the question list returns catalogue entries without planner or bucket internals', async () => {
  const w = harness({ kind: 'group_health' });
  const result = await w.service.questions({ holding: w.holding, adultId: 'adult-1' });
  assert.equal(result.catalogueVersion, CLAIM_CATALOGUE_VERSION);
  assert.deepEqual(Object.keys(result.catalogue).sort(), result.questions.map(entry => entry.questionId).sort());
  for (const entry of Object.values(result.catalogue)) {
    assert.equal(entry.legalReview, 'pending');
    for (const hidden of ['slot', 'bucket', 'groupFact', 'kinds', 'valueOfInformation']) assert.equal(hidden in entry, false, hidden);
  }
  assert.equal(result.catalogue['claim.cover_kind'].prompt.en, 'What kind of cover is this?');
});

// (g) route level
function routeHarness({ enabled = true, householdOf = 'household-1', roles = [{ role: 'owner' }], grant = 'grant-1' } = {}) {
  const inner = harness({ grant });
  const services = {
    holdings: { enabled: () => enabled },
    holdingPipelineRepository: { householdOfHolding: async () => householdOf, getHolding: async () => inner.holding },
    households: { listActiveRoles: async () => roles },
    claimQuestions: inner.service,
  };
  const get = path => handleHoldingClaimRoute({ req: { method: 'GET', headers: {} }, url: new URL(`http://x${path}`), principal: { adultId: 'adult-1' }, services });
  const post = (path, body) => handleHoldingClaimRoute({
    req: Object.assign(Readable.from([JSON.stringify(body)]), { method: 'POST', headers: { 'content-type': 'application/json' } }),
    url: new URL(`http://x${path}`), principal: { adultId: 'adult-1' }, services,
  });
  return { inner, get, post };
}
const bodyOf = (questionId, optionIds) => ({ questionId, optionIds, catalogueVersion: CLAIM_CATALOGUE_VERSION });

test('claim routes: other paths and methods are not handled', async () => {
  const w = routeHarness();
  assert.equal(await w.get('/api/v1/holdings/holding-1/intake-questions'), null);
  assert.equal(await w.get('/api/v1/holdings/holding-1/claim-answers'), null);
  assert.equal(await w.post('/api/v1/holdings/holding-1/claim-questions', {}), null);
});

test('claim routes: HOLDINGS off is 503, a foreign or missing holding and a non-owner are 404', async () => {
  await assert.rejects(routeHarness({ enabled: false }).get('/api/v1/holdings/holding-1/claim-questions'), { code: 'HOLDINGS_DISABLED', statusCode: 503 });
  await assert.rejects(routeHarness({ enabled: false }).post('/api/v1/holdings/holding-1/claim-answers', bodyOf('claim.cover_kind', ['top_up'])), { code: 'HOLDINGS_DISABLED', statusCode: 503 });
  for (const options of [{ householdOf: null }, { roles: [{ role: 'member' }] }, { roles: [] }]) {
    const w = routeHarness(options);
    await assert.rejects(w.get('/api/v1/holdings/holding-1/claim-questions'), { code: 'HOLDING_NOT_FOUND', statusCode: 404 });
    await assert.rejects(w.post('/api/v1/holdings/holding-1/claim-answers', bodyOf('claim.group.copay', ['yes'])), { code: 'HOLDING_NOT_FOUND', statusCode: 404 });
    assert.equal(w.inner.state.inserted.length, 0);
  }
  await assert.rejects(routeHarness().get('/api/v1/holdings/bad%20id/claim-questions'), { code: 'HOLDING_NOT_FOUND' });
});

test('claim routes: no grant is 403 for a memory item and a holding item; not sure stores nothing; a real answer is stored', async () => {
  const none = routeHarness({ grant: null });
  for (const body of [bodyOf('claim.group.copay', ['yes']), bodyOf('claim.cover_kind', ['group_health'])]) {
    await assert.rejects(none.post('/api/v1/holdings/holding-1/claim-answers', body), { code: 'CONSENT_REQUIRED', statusCode: 403 });
  }
  const unsure = await none.post('/api/v1/holdings/holding-1/claim-answers', bodyOf('claim.group.copay', ['not_sure']));
  assert.deepEqual([unsure.status, unsure.body.stored], [200, false]);
  assert.equal(none.inner.state.inserted.length, 0);

  const granted = routeHarness();
  const listed = await granted.get('/api/v1/holdings/holding-1/claim-questions');
  assert.equal(listed.status, 200);
  assert.ok(listed.body.questions.some(entry => entry.questionId === 'claim.group.copay'));
  const stored = await granted.post('/api/v1/holdings/holding-1/claim-answers', bodyOf('claim.group.copay', ['yes']));
  assert.deepEqual([stored.status, stored.body.stored], [200, true]);
});

// Review round 1 (#532): D1 offered-only answers, D3 no client-named grant, D2 grant passed on to the holding writes.
const nothingWritten = w => w.state.inserted.length + w.state.kindCalls.length + w.state.primaryCalls.length;

test('(1) a retail holding refuses every group-only item with 400, before the grant lookup and with no write', async () => {
  const w = harness({ kind: 'retail_health', kindSource: 'owner' });
  const groupOnly = CLAIM_CATALOGUE_V1.filter(item => item.slot.memberScope !== 'household' && item.kinds.length === 1 && item.kinds[0] === 'group');
  assert.ok(groupOnly.length >= 8);
  for (const item of groupOnly) {
    const optionId = item.input.options.find(option => option.id !== 'not_sure').id;
    await assert.rejects(w.tap(item.id, [optionId]), { code: 'QUESTION_ANSWER_INVALID', statusCode: 400 }, item.id);
  }
  // not sure is refused the same way: the question is not offered.
  await assert.rejects(w.tap('claim.group.copay', ['not_sure']), { code: 'QUESTION_ANSWER_INVALID' });
  assert.equal(nothingWritten(w), 0);
  assert.equal(w.grantLookups.length, 0);
  // A top-up only item on a retail holding, and a retail-or-top-up item on a govt holding.
  await assert.rejects(w.tap('claim.top_up_deductible', ['inr_300000']), { code: 'QUESTION_ANSWER_INVALID' });
  await assert.rejects(harness({ kind: 'govt_scheme', kindSource: 'owner' }).tap('claim.cb_amount', ['inr_0']), { code: 'QUESTION_ANSWER_INVALID' });
});

test('(2) a band with no trigger answer, or the wrong trigger answer, is 400; with the trigger it is stored', async () => {
  const w = harness({ kind: 'group_health' });
  for (const [band, bandOption] of [['claim.group.ped_wait_band', 'months_12'], ['claim.group.maternity_wait_band', 'months_9'], ['claim.group.room_cap_band', 'inr_3000'], ['claim.group.copay_band', 'pct_10'], ['claim.si_left_band', 'half']]) {
    await assert.rejects(w.tap(band, [bandOption]), { code: 'QUESTION_ANSWER_INVALID', statusCode: 400 }, band);
  }
  await w.tap('claim.group.ped_day_one', ['yes']);
  await assert.rejects(w.tap('claim.group.ped_wait_band', ['months_12']), { code: 'QUESTION_ANSWER_INVALID' }, 'yes does not open the band');
  assert.equal(w.state.inserted.length, 1);
  await w.tap('claim.group.ped_day_one', ['no']);
  assert.equal((await w.tap('claim.group.ped_wait_band', ['months_12'])).stored, true);
});

test('(3) a household group.exit answer with no group holding is 400; with a group holding elsewhere it is stored', async () => {
  const retail = harness({ kind: 'retail_health', kindSource: 'owner' });
  await assert.rejects(retail.tap('claim.group.exit', ['months_3']), { code: 'QUESTION_ANSWER_INVALID', statusCode: 400 });
  assert.equal(nothingWritten(retail), 0);
  const withGroup = harness({ kind: 'retail_health', kindSource: 'owner', otherKinds: ['group_health'] });
  assert.equal((await withGroup.tap('claim.group.exit', ['months_3'])).stored, true);
  // A critical-illness-only household has no engine kind at all: even priority is refused.
  await assert.rejects(harness({ kind: 'critical_illness' }).tap('claim.priority', ['money']), { code: 'QUESTION_ANSWER_INVALID' });
});

test('(4) a consentGrantId in the body is 400 for a memory item and a holding item, even when null', async () => {
  const w = harness();
  for (const questionId of ['claim.group.copay', 'claim.cover_kind']) {
    for (const consentGrantId of ['grant-1', null, '']) {
      await assert.rejects(w.service.answer({ holding: w.holding, adultId: 'adult-1', body: { questionId, optionIds: ['yes'], catalogueVersion: CLAIM_CATALOGUE_VERSION, consentGrantId } }),
        { code: 'QUESTION_ANSWER_INVALID', statusCode: 400, message: 'consentGrantId is not accepted here.' });
    }
  }
  assert.equal(nothingWritten(w), 0);
  assert.equal(w.grantLookups.length, 0);
});

test('(5) with the grant lookup empty a holding question is 403 with no setKind or setPrimary call; with a grant it is passed on', async () => {
  const none = harness({ grant: null });
  await assert.rejects(none.tap('claim.cover_kind', ['top_up']), { code: 'CONSENT_REQUIRED', statusCode: 403 });
  assert.deepEqual(none.state.kindCalls, []);
  const govt = harness({ kind: 'govt_scheme', kindSource: 'owner', grant: 'grant-9' });
  await govt.tap('claim.govt_primary', ['yes']);
  await govt.tap('claim.cover_kind', ['govt_scheme']);
  assert.deepEqual([govt.state.primaryGrants, govt.state.kindGrants], [['grant-9'], ['grant-9']]);
});

test('R21 D3: govt_primary on a non-government cover is refused with 400 before any grant lookup or write; on a government scheme not_sure is still accepted', async () => {
  for (const kind of ['retail_health', 'group_health', 'top_up']) {
    const w = harness({ kind, kindSource: 'owner' });
    for (const optionIds of [['not_sure'], ['yes'], ['no']]) {
      await assert.rejects(w.tap('claim.govt_primary', optionIds), { code: 'QUESTION_ANSWER_INVALID', statusCode: 400 }, `${kind} ${optionIds}`);
    }
    assert.equal(w.state.primaryCalls.length + w.state.inserted.length + w.grantLookups.length, 0, kind);
  }
  const govt = harness({ kind: 'govt_scheme', kindSource: 'owner' });
  const unsure = await govt.tap('claim.govt_primary', ['not_sure']);
  assert.equal(unsure.stored, false);
  assert.equal(unsure.status, 'unknown');
});

test('K3: each holding record key has a one-line statement stem without a question mark (stems are FOR LEGAL REVIEW)', () => {
  const stems = { plan_variant: 'Plan variant', addons_opted: 'Add-ons bought', addons_section_read: 'Add-on section read in full', si_basis: 'Sum insured basis' };
  const values = { plan_variant: { text: 'Gold' }, addons_opted: { text: 'none' }, addons_section_read: { value: true }, si_basis: { value: 'floater' } };
  for (const [key, stem] of Object.entries(stems)) {
    assert.ok(PHRASED_FACT_KEYS.includes(key), key);
    const line = factAnswerPhrase({ factKey: key, entry: getPolicyFactKey(key), value: values[key] });
    assert.ok(line.startsWith(`${stem}: `), line);
    assert.doesNotMatch(line, /\?/);
    assert.equal(line.includes('\n'), false);
  }
});
