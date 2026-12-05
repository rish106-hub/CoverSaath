import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { eraseMemoryForConsentGrant, eraseMemoryForDocuments, eraseMemoryForHousehold, eraseMemoryForMember } from '../src/backend/repositories/memory-erasure.js';
import { InsurerReplyRepository } from '../src/backend/repositories/insurer-reply-repository.js';

// Erasure of chat threads that cite a declaration, payment, due or member (retrieval_traces.chunk_ids `decl:`, `pay:`, `due:`, `member:`).
// Priya's rule: when a declaration or payment is edited or deleted, or consent is revoked, no old chat answer quoting it may survive.
// Each case seeds a citing thread and an unrelated thread of the same household. Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const code = expected => error => { assert.equal(error.code, expected, `${error.code}: ${error.message}`); return true; };

async function world(t) {
  const fresh = await freshDatabase(t);
  const { handle, services, db } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.profileGrant = 'pi-a';
  await insert(handle.pool, 'consent_grants', { id: a.profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const base = { householdId: a.household, adultId: a.adult, consentGrantId: a.profileGrant };
  const declaration = await services.declarations.create({ ...base, memberId: a.member, kind: 'habit', label: 'synthetic habit' });
  await insert(handle.pool, 'household_members', { id: 'dep-e', household_id: a.household, adult_user_id: null, member_kind: 'dependent' });
  const depDeclaration = await services.declarations.create({ ...base, memberId: 'dep-e', kind: 'habit', label: 'synthetic dependant habit' });
  const payment = await services.premiums.recordPayment({ ...base, holdingId: holding.id, amountPaise: 5000, paidOn: '2026-01-15' });
  const due = await services.premiums.addDue({ ...base, holdingId: holding.id, dueOn: '2026-03-01', amountPaise: 5000 });
  const cite = async (chunkIds, holdingIds = []) => {
    const thread = await services.chatRepository.createThread({ householdId: a.household, adultId: a.adult });
    await services.chatRepository.appendExchange({
      householdId: a.household, threadId: thread.id, user: { text: 'synthetic question' },
      assistant: { text: 'synthetic answer', intent: 'memory', answerSource: 'deterministic' }, trace: { mode: 'facts_only', chunkIds, holdingIds },
    });
    return thread.id;
  };
  const alive = async threadId => Number((await db.one('SELECT count(*) AS n FROM chat_threads WHERE id = ?', [threadId])).n) === 1;
  const traces = async threadId => Number((await db.one('SELECT count(*) AS n FROM retrieval_traces WHERE thread_id = ?', [threadId])).n);
  return { ...fresh, a, base, holding, declaration, depDeclaration, payment, due, cite, alive, traces };
}

// Seeds the citing thread and an unrelated one, runs the action, then checks only the citing thread (and its traces) went.
async function expectErased(t, chunkIdsOf, action, holdingIdsOf = () => []) {
  const s = await world(t);
  const citing = await s.cite(chunkIdsOf(s), holdingIdsOf(s));
  const unrelated = await s.cite(['decl:decl-unrelated']);
  assert.equal(await s.alive(citing), true);
  await action(s);
  assert.equal(await s.alive(citing), false, 'the citing thread is gone');
  assert.equal(await s.traces(citing), 0, 'its traces are gone');
  assert.equal(await s.alive(unrelated), true, 'an unrelated thread survives');
}

test('declaration update deletes the thread that cited it', opts, async t => {
  await expectErased(t, s => [`decl:${s.declaration.id}`], s => s.services.declarations.update({ ...s.base, declarationId: s.declaration.id, label: 'changed', ifMatch: 1 }));
});

test('declaration delete deletes the thread that cited it', opts, async t => {
  await expectErased(t, s => [`decl:${s.declaration.id}`], s => s.services.declarations.delete({ householdId: s.a.household, adultId: s.a.adult, declarationId: s.declaration.id }));
});

test('payment delete deletes the thread that cited it', opts, async t => {
  await expectErased(t, s => [`pay:${s.payment.id}`], s => s.services.premiums.deletePayment({ householdId: s.a.household, adultId: s.a.adult, paymentId: s.payment.id }));
});

test('marking a due paid deletes the thread that cited it', opts, async t => {
  await expectErased(t, s => [`due:${s.due.id}`], s => s.services.premiums.markDuePaid({ ...s.base, dueId: s.due.id, paymentId: s.payment.id }));
});

test('revoking the profile_intake grant deletes threads citing what was written under it', opts, async t => {
  await expectErased(t, s => [`decl:${s.declaration.id}`, `pay:${s.payment.id}`], s => s.services.consents.revoke({ grantId: s.a.profileGrant, revokedByAdultId: s.a.adult, reason: 'test' }));
  await expectErased(t, s => [`due:${s.due.id}`], s => s.services.consents.revoke({ grantId: s.a.profileGrant, revokedByAdultId: s.a.adult, reason: 'test' }));
});

test('member removal deletes threads citing the member or one of their declarations', opts, async t => {
  for (const pick of [s => [`member:dep-e`], s => [`decl:${s.depDeclaration.id}`]]) {
    await expectErased(t, s => pick(s), async s => { await s.services.householdApp.deleteMember({ householdId: s.a.household, actorAdultId: s.a.adult, memberId: 'dep-e' }); });
  }
});

test('a failed write rolls back and keeps the citing thread', opts, async t => {
  const s = await world(t);
  const citing = await s.cite([`decl:${s.declaration.id}`, `pay:${s.payment.id}`, `due:${s.due.id}`]);
  await assert.rejects(s.services.declarations.update({ ...s.base, declarationId: s.declaration.id, label: 'changed', ifMatch: 99 }), code('REVISION_CONFLICT'));
  await assert.rejects(s.services.declarations.delete({ householdId: s.a.household, adultId: s.a.adult, declarationId: 'decl-missing' }), code('DECLARATION_NOT_FOUND'));
  await assert.rejects(s.services.premiums.deletePayment({ householdId: s.a.household, adultId: s.a.adult, paymentId: 'ppay-missing' }), code('PREMIUM_NOT_FOUND'));
  await assert.rejects(s.services.premiums.markDuePaid({ ...s.base, dueId: s.due.id, paymentId: 'ppay-missing' }), code('PREMIUM_NOT_FOUND'));
  assert.equal(await s.alive(citing), true);
  assert.equal(await s.traces(citing), 1);
});

test('a memory-served thread citing contact and hospital ids is deleted when the holding\'s document is erased', opts, async t => {
  // A memory-served turn traces the holding it read (its trace holding_ids) next to `contact:` and `hosp:` ids; erasing that holding's document must take the thread.
  await expectErased(t, s => [`contact:k-phone`, `hosp:ins-one`, `member:${s.a.member}`],
    s => s.db.transaction(() => eraseMemoryForDocuments(s.db, { householdId: s.a.household, documentIds: [s.a.document] })),
    s => [s.holding.id]);
});

// T425a (migration 083, ADR 0047): a pasted insurer reply is erased by every path that erases the memory it hangs on. Each row seeds the reply
// under the profile_intake grant, runs one path through its real function, and checks the row is gone and counted; another row of the same
// household that the path must not touch survives.
async function replyWorld(t) {
  const s = await world(t);
  await insert(s.handle.pool, 'consent_scopes', { id: 'scope-pi-erasure', consent_grant_id: s.a.profileGrant, resource_type: 'profile_field', action: 'collect', data_category: 'health_or_policy_content', recipient: null });
  const replies = new InsurerReplyRepository(s.db, { households: s.services.households, audit: s.services.audit });
  const add = (extra = {}) => replies.create({ householdId: s.a.household, adultId: s.a.adult, holdingId: s.holding.id, topicKeys: ['room_rent_limit'], question: 'synthetic question', replyText: 'synthetic reply text', consentGrantId: s.a.profileGrant, ...extra });
  const remaining = async () => Number((await s.db.one('SELECT count(*) AS n FROM insurer_replies WHERE household_id = ?', [s.a.household])).n);
  return { ...s, replies, add, remaining };
}

test('insurer reply: revoking its profile_intake grant deletes it and counts it', opts, async t => {
  const s = await replyWorld(t);
  await s.add();
  assert.equal(await s.remaining(), 1);
  const counts = await s.db.transaction(() => eraseMemoryForConsentGrant(s.db, { householdId: s.a.household, consentGrantId: s.a.profileGrant }));
  assert.equal(counts.insurerReplies, 1);
  assert.equal(await s.remaining(), 0);
});

test('insurer reply: a real revoke of the profile_intake grant deletes it, a revoke of another grant leaves it', opts, async t => {
  const s = await replyWorld(t);
  await insert(s.handle.pool, 'consent_grants', { id: 'cr-other', household_id: s.a.household, subject_adult_id: s.a.adult, purpose: 'coverage_reconstruction' });
  await s.add();
  await s.services.consents.revoke({ grantId: 'cr-other', revokedByAdultId: s.a.adult, reason: 'test' });
  assert.equal(await s.remaining(), 1, 'the chat grant revoke leaves the reply and its question');
  await s.services.consents.revoke({ grantId: s.a.profileGrant, revokedByAdultId: s.a.adult, reason: 'test' });
  assert.equal(await s.remaining(), 0);
});

test('insurer reply: household erasure deletes it and counts it', opts, async t => {
  const s = await replyWorld(t);
  await s.add();
  const counts = await s.db.transaction(() => eraseMemoryForHousehold(s.db, { householdId: s.a.household }));
  assert.equal(counts.insurerReplies, 1);
  assert.equal(await s.remaining(), 0);
});

test('insurer reply: erasing the holding document deletes it and counts it', opts, async t => {
  const s = await replyWorld(t);
  await s.add();
  const counts = await s.db.transaction(() => eraseMemoryForDocuments(s.db, { householdId: s.a.household, documentIds: [s.a.document] }));
  assert.equal(counts.insurerReplies, 1);
  assert.equal(await s.remaining(), 0);
});

test('insurer reply: removing a member deletes the replies that cited them and leaves the others', opts, async t => {
  const s = await replyWorld(t);
  await insert(s.handle.pool, 'household_members', { id: 'dep-r', household_id: s.a.household, adult_user_id: null, member_kind: 'dependent' });
  await s.add({ memberIds: ['dep-r'], replyText: 'about the dependant' });
  await s.add({ memberIds: [s.a.member], replyText: 'about the owner' });
  await s.add({ replyText: 'about nobody' });
  const counts = await s.db.transaction(() => eraseMemoryForMember(s.db, { householdId: s.a.household, memberId: 'dep-r' }));
  assert.equal(counts.insurerReplies, 1);
  assert.equal(await s.remaining(), 2);
});

test('insurer reply: deleting the holding itself removes it through the foreign key backstop', opts, async t => {
  const s = await replyWorld(t);
  await s.add();
  await s.db.run('DELETE FROM policy_holdings WHERE id = ?', [s.holding.id]);
  assert.equal(await s.remaining(), 0);
});

test('insurer reply: a reply created with a member: prefixed id is erased with that member (fix1 F3)', opts, async t => {
  const s = await replyWorld(t);
  await insert(s.handle.pool, 'household_members', { id: 'dep-p', household_id: s.a.household, adult_user_id: null, member_kind: 'dependent' });
  await s.add({ memberIds: ['member:dep-p'] });
  const counts = await s.db.transaction(() => eraseMemoryForMember(s.db, { householdId: s.a.household, memberId: 'dep-p' }));
  assert.equal(counts.insurerReplies, 1);
  assert.equal(await s.remaining(), 0);
});
