import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { insurerPackWindows, insurerWindowBlocked } from '../src/backend/services/policy-evidence-service.js';
import { contentTerms } from '../src/features/insurance-rules/clause-answer.js';
import { expandLay, LAY_TO_POLICY } from '../src/features/insurance-rules/insurance-synonyms.js';
import { INSURER_CONDITIONAL_MODEL_LABEL, INSURER_MODEL_LABEL, insurerBudgetFromEnv } from '../src/backend/services/chat-v1-service.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { createModelRouter } from '../src/integrations/index.js';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// T3.10: ranked (model-input) insurer retrieval. A and A3: clause headings and list lead-ins give context to the rows under them, and a lead-in with
// short rows is one ranked block. B: schedule references in rule prose stay out of the schedule filter in ranked mode only. C: lines of another plan
// option or an add-on are marked `conditional` and sent under their own label. D: lay phrasings of the co-payment definition expand.
// Synthetic pack text only (no insurer wording), pure stubs except the one chat-label test, which needs PostgreSQL like tests/insurer-ranked-chat.test.mjs.

const HOUSEHOLD = 'hh-1';
const HOLDING = 'hold-1';
const VERSION = 'ver_t310_1';
// Unrelated sentences so term document frequencies are not degenerate.
const FILLER = [
  'Ambulance charges are reimbursed for road transport to the nearest network hospital.',
  'Dental treatment is excluded unless it follows an accident that needs surgery.',
  'The insurer reviews each proposal and may ask for a medical examination first.',
  'Maternity expenses are payable after a waiting period stated in the wording.',
  'Organ donor expenses are covered when the recipient is an insured person.',
  'Domiciliary treatment is covered when the patient cannot be moved to a hospital.',
];
const packOf = (pages, productName = 'my Zeta Secure') => ({
  packVersion: 'e'.repeat(64), product: { productId: 'prod_t310', productName }, version: { versionId: VERSION },
  documents: [{ documentId: 'doc_t310', sha256: 'd'.repeat(64), pages: pages.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
  chunks: pages.map((text, i) => ({ id: `doc_t310:p${i + 1}:c0`, documentId: 'doc_t310', pageNumber: i + 1, text })),
});
const wordingOver = body => createInsurerWording({
  fssHandoffs: { linkFor: async () => ({ householdId: HOUSEHOLD, versionId: VERSION }) },
  referenceCache: { get: async key => (key === packCacheKey('pages', VERSION) ? { body, signature: signatureFor(body) } : null) },
  holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
});
const ask = (pages, question, { mode = 'ranked', limit = 24, productName } = {}) => wordingOver(packOf([...pages, FILLER.join('\n')], productName))
  .linesFor({ householdId: HOUSEHOLD, holdingIds: [HOLDING], question, limit, mode });

test('A: list items under a clause heading rank on the heading terms, text and page unchanged', async () => {
  const items = ['a. Within 24 hours from the date of emergency Hospitalization', 'b. At least 48 hours prior to admission in Hospital'];
  const page = `1.1. Notification of a Claim\n${items.join('\n')}`;
  const out = await ask([page], 'how long to notify the insurer of a claim', { limit: 5 });
  for (const item of items) {
    const hit = out.find(line => line.line === item);
    assert.ok(hit, `${item} in top-k: ${JSON.stringify(out.map(x => x.line))}`);
    assert.equal(hit.page, 1);
    assert.ok(page.includes(hit.line), 'a quote cut from the line is an exact substring of the pack');
  }
});

test('A: context weight is a half, and a window not under the heading gains nothing', async () => {
  const under = 'a. Within 24 hours from the date of emergency Hospitalization';
  const other = 'a. Within 24 hours from the date of planned Hospitalization';
  const page = `1.1. Notification of a Claim\n${under}\n2.4. Grace Period Rules\n${other}`;
  const out = await ask([page], 'how long to notify the insurer of a claim', { limit: 5 });
  const scoreOf = line => out.find(item => item.line === line)?.score ?? 0;
  assert.ok(scoreOf(under) > scoreOf(other), JSON.stringify(out.map(x => [x.line, x.score])));
  assert.equal(scoreOf(other), 0, 'a window under another heading gains no heading terms');
  // The same words in the window's own text count in full; as heading context they count for less (half).
  const own = 'b. Within 24 hours from notification of a claim for emergency Hospitalization';
  const both = await ask([`${page}\n3.1. Other Rules\n${own}`], 'how long to notify the insurer of a claim', { limit: 8 });
  const ownScore = both.find(item => item.line === own)?.score ?? 0;
  const ctxScore = both.find(item => item.line === under)?.score ?? 0;
  assert.ok(ctxScore > 0 && ctxScore < ownScore, `${ctxScore} vs ${ownScore}`);
});

test('A: a lead-in with short rows is one ranked block of at most 600 characters on one page', async () => {
  const lead = 'The sequence of utilization of Sum Insured is as follows:';
  const page = `${lead}\na. Alpha benefit\nb. Beta amount\nc. Gamma bonus\nd. Delta restore`;
  const out = await ask([page], 'in what order is the sum insured used', { limit: 5 });
  const block = out.find(item => item.line.startsWith(lead) && item.line.includes('Delta restore'));
  assert.ok(block, JSON.stringify(out.map(x => x.line)));
  assert.equal(block.page, 1);
  assert.ok(block.line.length <= 600);
  for (const row of ['a. Alpha benefit', 'b. Beta amount', 'c. Gamma bonus', 'd. Delta restore']) assert.ok(block.line.includes(row));
});

test('A: a table lead-in with short rows returns a block holding both rows', async () => {
  const page = 'The grace period for payment of renewal is given in the table below:\nOption 1 Yearly 30 days\nOption 4 Monthly 15 Days';
  const out = await ask([page], 'grace period days monthly', { limit: 5 });
  assert.ok(out.some(item => item.line.includes('Option 1 Yearly 30 days') && item.line.includes('Option 4 Monthly 15 Days')), JSON.stringify(out.map(x => x.line)));
});

test('A: a lead-in followed by a contact list is never returned as a block, and no returned line holds a contact value', async () => {
  const lead = 'For grievances you may contact the insurer as follows:';
  const page = `${lead}\nCall us at 022 6158 2020\nWrite to care@insurer.example.invalid\nVisit www.insurer.example.invalid`;
  const out = await ask([page], 'how to contact the insurer for grievances', { limit: 10 });
  assert.ok(out.some(item => item.line === lead), 'the lead-in alone is still a window');
  assert.ok(!out.some(item => /6158|@|www\./.test(item.line)), JSON.stringify(out.map(x => x.line)));
});

test('A: rows that pass alone but are blocked once joined are dropped as a block', async () => {
  const lead = 'The persons who can use this cover are listed as follows:';
  const rows = ['a. The Policyholder may', 'b. Ramesh Kumar'];
  for (const row of rows) assert.equal(insurerWindowBlocked(row, { scheduleRefs: true }), false, `alone: ${row}`);
  assert.equal(insurerWindowBlocked(`${lead} ${rows.join(' ')}`, { scheduleRefs: true }), true, 'joined');
  const out = await ask([`${lead}\n${rows.join('\n')}`], 'who can use this cover', { limit: 10 });
  assert.ok(out.some(item => item.line === lead), 'the lead-in alone is still a window');
  assert.ok(!out.some(item => /Ramesh/.test(item.line)), JSON.stringify(out.map(x => x.line)));
});

test('A3: sequence and utilization alias to order and used in ranked terms only', async () => {
  // Literal captured on the diff base: contentTerms (floor, residual terms, code-answer gates) must not move.
  assert.deepEqual(contentTerms('utilization sequence'), ['utilisation', 'sequenc']);
  const line = 'The sequence of utilisation of the sum insured is fixed by the wording of this policy.';
  const out = await ask([line], 'in what order is the sum insured used', { limit: 3 });
  assert.equal(out[0]?.line, line);
});

test('A: short rows alone are not windows, and the 24-line cap and character budget are unchanged', async () => {
  const out = await ask(['a. Alpha benefit\nb. Beta amount\nc. Gamma bonus'], 'alpha benefit beta amount gamma bonus', { limit: 10 });
  assert.deepEqual(out.filter(item => /Alpha|Beta|Gamma/.test(item.line)), []);
  assert.deepEqual(insurerBudgetFromEnv({}), { modelCap: 24, charBudget: 2400, minScore: 0 });
});

test('B: schedule-reference rule prose is kept only with scheduleRefs', () => {
  const rule = "Room rent limit shall be 'At Actuals' unless otherwise specified in the Policy Schedule.";
  assert.equal(insurerWindowBlocked(rule, { scheduleRefs: true }), false);
  assert.equal(insurerWindowBlocked(rule), true);
  assert.equal(insurerWindowBlocked(rule, {}), true);
});

test('B: ranked linesFor returns the rule line, floor linesFor does not', async () => {
  const rule = "Room rent limit shall be 'At Actuals' unless otherwise specified in the Policy Schedule.";
  const question = 'Is there a room rent limit?';
  const ranked = await ask([rule], question, { limit: 5 });
  assert.ok(ranked.some(item => item.line === rule), JSON.stringify(ranked.map(x => x.line)));
  const floor = await ask([rule], question, { mode: 'floor', limit: 5 });
  assert.ok(!floor.some(item => item.line === rule));
});

test('B: schedule rows and references with values stay blocked with and without scheduleRefs', () => {
  const rows = [
    'Policy Schedule shows the room rent limit and the sum insured for every insured person.',
    'Policy Schedule: Name of the insured person and the address are printed on this page.',
    'Policy Schedule No 1234 lists the cover that applies to every insured person here.',
    'Room rent limit is as specified in the Policy Schedule: Sum Insured and Room Category.',
    'Room rent limit is as specified in the Policy Schedule No 55 issued with this cover.',
    'Room rent limit is as specified in the Policy Schedule dated 20240115 for the insured.',
    'Room rent limit is as specified in the Policy Schedule sent to rao@insurer.example.invalid today.',
    'Room rent limit is as specified in the Policy Schedule issued to Mr Rao for the family.',
    'Sum Insured as per Policy Schedule Rupees Five Lakh for every insured person in the family.',
    'Period of Insurance as stated in the Policy Schedule from first April to thirty-first March each year.',
    'Room rent limit is as specified in the Policy Schedule of रमेश for the family.',
  ];
  for (const row of rows) {
    assert.equal(insurerWindowBlocked(row), true, `default: ${row}`);
    assert.equal(insurerWindowBlocked(row, { scheduleRefs: true }), true, `scheduleRefs: ${row}`);
  }
});

test('B: no prototype environment switch is left in src, and the window reader is unchanged without scheduleRefs', () => {
  const walk = dir => readdirSync(dir).flatMap(name => (statSync(join(dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));
  const root = fileURLToPath(new URL('../src', import.meta.url));
  for (const file of walk(root).filter(name => name.endsWith('.js'))) assert.ok(!readFileSync(file, 'utf8').includes('T310_'), file);
  const body = packOf([[
    'Room rent limit shall be At Actuals unless otherwise specified in the Policy Schedule.',
    'Ambulance charges are reimbursed for road transport to the nearest network hospital.',
    'Policy Schedule shows the room rent limit and the sum insured for every insured person.',
  ].join('\n')]);
  const lines = insurerPackWindows({ body, match: line => line.length >= 20, limit: 50 }).map(hit => hit.line);
  assert.deepEqual(lines, ['Ambulance charges are reimbursed for road transport to the nearest network hospital.']);
});

const OWN = 'Zeta Secure plan covers cataract surgery after a waiting period of two years.';
const OTHER = 'Zeta Lite plan covers shared room accommodation for the insured person.';
const BOTH = 'Zeta Secure plan and Zeta Lite plan cover day care procedures listed in the policy wording.';
const NONE = 'Hospital room charges are payable up to the limit stated in the policy wording.';
const ADDON_LEAD = 'The policy offers following Add on Covers:';
const ADDON_ITEM = '4. Unlimited Restore (Add on): Provides unlimited restoration of the sum insured after it is used.';
const conditionalOf = (out, line) => out.find(item => item.line === line)?.conditional === true;

test('C: another plan option and an add-on list line are conditional and still sent; own plan, both and no plan are not', async () => {
  const pages = [`${OWN}\n${OTHER}\n${BOTH}\n${NONE}\n${ADDON_LEAD}\n${ADDON_ITEM}`];
  const out = await ask(pages, 'does the policy cover shared room, cataract, day care, room charges and unlimited restore of the sum insured', { limit: 30 });
  for (const line of [OTHER, ADDON_ITEM]) assert.ok(out.some(item => item.line === line), `sent: ${line}`);
  assert.equal(conditionalOf(out, OTHER), true);
  assert.equal(conditionalOf(out, ADDON_ITEM), true);
  for (const line of [OWN, BOTH, NONE]) {
    assert.ok(out.some(item => item.line === line), `sent: ${line}`);
    assert.equal(conditionalOf(out, line), false, line);
  }
  // Floor mode carries the mark only as a pass-through; the line text is the pack's.
  const floor = await ask(pages, 'is shared room accommodation covered', { mode: 'floor', limit: 5 });
  const lite = floor.find(item => item.line === OTHER);
  assert.ok(lite && lite.conditional === true);
});

test('C: the conditional label is its own text, the plain label is unchanged, and the source marks it for legal review', () => {
  assert.equal(INSURER_MODEL_LABEL, "Insurer wording for the linked plan (general product text, not the household's uploaded document, not checked)");
  assert.notEqual(INSURER_CONDITIONAL_MODEL_LABEL, INSURER_MODEL_LABEL);
  assert.ok(INSURER_CONDITIONAL_MODEL_LABEL.includes("applies only if the household's schedule lists that plan or add-on"));
  const source = readFileSync(new URL('../src/backend/services/chat-v1-service.js', import.meta.url), 'utf8').split('\n');
  const at = source.findIndex(line => line.startsWith('export const INSURER_CONDITIONAL_MODEL_LABEL'));
  assert.ok(at > 0 && source[at - 1].includes('FOR LEGAL REVIEW'));
});

const opts = postgresTestOptions();
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};

test('C: the model prompt gives a conditional line the conditional label and every other insurer line the plain one', opts, async t => {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a-anthropic', consent_grant_id: 'cr-a', resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const sent = [];
  const gateway = createChatModelGateway({
    env: ENV, router: createModelRouter({ env: ENV }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: settings => ({ async generate({ prompt }) { sent.push(`${settings.instructions}\n${prompt}`); return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } }; } }),
  });
  const services = createBackendServices(db, { env: ENV, modelGateway: gateway });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await insert(handle.pool, 'policy_profiles', { id: 'profile-t310', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  await handle.pool.query('UPDATE policy_holdings SET policy_profile_id = $1 WHERE id = $2', ['profile-t310', holding.id]);
  await services.fssHandoffs.link({ householdId: a.household, holdingId: holding.id, productId: 'prod_t310', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  const body = packOf([`${OWN}\n${OTHER}\n${NONE}`, FILLER.join('\n')]);
  await services.referenceCache.put({ key: packCacheKey('pages', VERSION), body, signature: signatureFor(body) });
  const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household, holding_id: holding.id } })).thread;
  const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId: thread.id, body: { message: 'Is shared room accommodation covered, and the cataract surgery and room charges?' } });
  await run.run(() => {});
  const prompt = sent.find(text => text.includes(OTHER));
  assert.ok(prompt, 'the conditional line reaches the model');
  const slotOf = line => { const at = prompt.indexOf(line); return prompt.slice(Math.max(0, at - 400), at); };
  assert.ok(slotOf(OTHER).includes(INSURER_CONDITIONAL_MODEL_LABEL), 'conditional label on the other plan line');
  assert.ok(!slotOf(OTHER).endsWith(INSURER_MODEL_LABEL));
  for (const line of [OWN, NONE]) if (prompt.includes(line)) assert.ok(slotOf(line).includes(INSURER_MODEL_LABEL), `plain label on: ${line}`);
});

test('D: lay orders of the co-payment definition expand to copayment deductible bear', () => {
  for (const ask of ['share the cost', 'do I pay a part of the claim', 'bear a portion of the bill', 'pay a percentage of my claim']) {
    assert.ok(expandLay(ask).includes('copayment deductible bear'), ask);
  }
});

test('D: part of the claim kitna katega stays unexpanded, the list has 16 entries, cost sharing is unchanged', () => {
  assert.equal(expandLay('part of the claim kitna katega'), '');
  // R28-2: one IRDAI-sourced lay entry (room, boarding and nursing).
  assert.equal(LAY_TO_POLICY.length, 16);
  for (const ask of ['cost sharing', 'out of pocket']) assert.ok(expandLay(ask).includes('copayment deductible'), ask);
});
