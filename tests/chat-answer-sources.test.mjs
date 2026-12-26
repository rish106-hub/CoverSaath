import assert from 'node:assert/strict';
import test from 'node:test';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { householdLock } from '../src/backend/database/postgres/locks.js';
import { insert } from './support/postgres-fixtures.mjs';
import { ANALYSIS_ERROR_CODES } from '../src/contracts/error-codes.js';
import { errorResponse } from '../src/server/routes/v1-backend-routes.js';
import { claimWorld, HOSPITAL, LIMIT } from './support/claim-answer-world.mjs';

// A stored chat answer never outlives the document, consent or policy it was computed from. Real services, real PostgreSQL, synthetic data, no model call.
const opts = postgresTestOptions();

test('erasing a linked document removes the claim answer that used it', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const { threadId, text } = await w.askClaim();
  assert.match(text, LIMIT, 'the answer used the linked document');
  await w.eraseDocument(w.linkedDocument);
  assert.equal((await w.db.one('SELECT count(*)::int AS n FROM policy_holdings WHERE household_id = ?', [w.a.household])).n, 2, 'both policies stay');
  assert.equal(await w.threadExists(threadId), false);
});

test('withdrawing profile consent removes the claim answer that used stored claim answers', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const { threadId, text } = await w.askClaim();
  assert.match(text, HOSPITAL, 'the answer names the stored hospital');
  await w.revoke(w.profileGrant);
  assert.equal(await w.threadExists(threadId), false);
});

test('an answer is not stored when its policy was erased while it was being prepared', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const threadId = await w.newThread();
  w.beforeStore(() => w.eraseDocument(w.a.document));
  const out = await w.ask(threadId);
  assert.equal(await w.storedTurns(threadId), 0);
  assert.equal(out.some(([event]) => event === 'answer' || event === 'delta'), false, 'nothing was shown');
});
test('a claim answer goes with a document that was unlinked before it was erased', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const { threadId } = await w.askClaim();
  assert.equal((await w.services.holdingPipelineRepository.unlinkDocument({ householdId: w.a.household, holdingId: w.group, documentId: w.linkedDocument })).unlinked, true);
  await w.eraseDocument(w.linkedDocument);
  assert.equal(await w.threadExists(threadId), false);
});

test('withdrawing any consent behind the facts of a claim answer removes it', opts, async t => {
  const fresh = await freshDatabase(t);
  const w = await claimWorld(fresh);
  for (const grantId of ['consent-l', w.chatGrant]) {
    const { threadId } = await w.askClaim();
    await w.revoke(grantId);
    assert.equal(await w.threadExists(threadId), false, grantId);
  }
});

test('removing one declaration about the patient removes the claim answer', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const declaration = await w.services.declarations.create({ householdId: w.a.household, adultId: w.a.adult, memberId: w.a.member, kind: 'pre_existing_disease', label: 'Asthma', declaredToInsurer: true, consentGrantId: w.profileGrant });
  const { threadId } = await w.askClaim();
  await w.services.declarations.delete({ householdId: w.a.household, adultId: w.a.adult, declarationId: declaration.id });
  assert.equal(await w.threadExists(threadId), false);
});

test('answers whose sources are still valid stay', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const { threadId } = await w.askClaim();
  const other = await w.newThread(w.retail);
  await w.ask(other, 'What is my sum insured?');
  assert.equal(await w.storedTurns(other), 2);
  const loose = await w.addDocument('x');
  await w.eraseDocument(loose);
  await w.revoke('consent-x');
  assert.equal(await w.threadExists(threadId), true, 'an unrelated document and consent change nothing');
  await w.eraseDocument(w.linkedDocument);
  assert.equal(await w.threadExists(threadId), false);
  assert.equal(await w.threadExists(other), true, 'an answer from the other policy stays');
  await w.revoke(w.profileGrant);
  assert.equal(await w.threadExists(other), true, 'an answer from a printed fact does not rest on profile consent');
});

test('sources that go while the answer is prepared: refused, then a clean retry', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  for (const gone of [() => w.eraseDocument(w.linkedDocument), () => w.revoke(w.profileGrant)]) {
    const threadId = await w.newThread();
    w.beforeStore(gone);
    const out = await w.ask(threadId);
    assert.deepEqual(out.filter(([event]) => ['answer', 'delta', 'error', 'done'].includes(event)), [['error', { code: 'CHAT_TURN_FAILED' }]]);
    assert.equal(await w.storedTurns(threadId), 0);
    const retry = await w.ask(threadId);
    assert.ok(w.textOf(retry).length > 0);
    assert.equal(await w.storedTurns(threadId), 2);
  }
  assert.doesNotMatch((await w.askClaim()).text, LIMIT);
  assert.doesNotMatch((await w.askClaim()).text, HOSPITAL);
});

test('any answer type is refused when its policy goes, and an unrelated change does not refuse it', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const analytics = 'analytics-a';
  await w.insertGrant(analytics, 'analytics');
  const kept = await w.newThread();
  w.beforeStore(() => w.revoke(analytics));
  await w.ask(kept, 'What is my sum insured?');
  assert.equal(await w.storedTurns(kept), 2);
  const threadId = await w.newThread();
  w.beforeStore(() => w.eraseDocument(w.a.document));
  await w.ask(threadId, 'What is my sum insured?');
  assert.equal(await w.storedTurns(threadId), 0);
});

// The erasure holds the household lock, uncommitted, while the answer tries to be stored.
async function overlap(w, { rollback }) {
  const threadId = await w.newThread();
  const gate = Promise.withResolvers();
  const erased = Promise.withResolvers();
  let erasure;
  w.beforeStore(async () => {
    erasure = w.db.transaction(async () => {
      await w.eraseDocument(w.linkedDocument);
      erased.resolve();
      await gate.promise;
      if (rollback) throw new Error('rolled back');
    }, { locks: [householdLock(w.a.household)] }).then(() => 'committed', error => error.message);
    await erased.promise;
  });
  const turn = w.ask(threadId);
  await erased.promise;
  // The store step is really waiting on the lock before the erasure ends.
  for (let i = 0; i < 200; i += 1) {
    if ((await w.handle.pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).rows[0].n > 0) break;
    assert.notEqual(i, 199, 'the store step never waited');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  gate.resolve();
  await turn;
  return { threadId, outcome: await erasure };
}

test('an erasure that commits first wins over the answer waiting behind it', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const { threadId, outcome } = await overlap(w, { rollback: false });
  assert.equal(outcome, 'committed');
  assert.equal(await w.storedTurns(threadId), 0);
});

test('an erasure that rolls back leaves the waiting answer stored, and a later erasure removes it', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const { threadId, outcome } = await overlap(w, { rollback: true });
  assert.equal(outcome, 'rolled back');
  assert.equal(await w.storedTurns(threadId), 2);
  await w.eraseDocument(w.linkedDocument);
  assert.equal(await w.threadExists(threadId), false);
});

test('a rolled back withdrawal keeps the claim answer', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const { threadId } = await w.askClaim();
  await assert.rejects(w.db.transaction(async () => { await w.revoke(w.profileGrant); throw new Error('rolled back'); }, { locks: [householdLock(w.a.household)] }), /rolled back/);
  assert.equal(await w.threadExists(threadId), true);
});

const declare = (w, extra = {}) => w.services.declarations.create({ householdId: w.a.household, adultId: w.a.adult, memberId: w.a.member, kind: 'pre_existing_disease', label: 'Cataract', declaredToInsurer: false, consentGrantId: w.profileGrant, ...extra });
const removeDeclaration = (w, { id }) => w.services.declarations.delete({ householdId: w.a.household, adultId: w.a.adult, declarationId: id });

async function addChild(w) {
  await insert(w.handle.pool, 'household_members', { id: 'member-child', household_id: w.a.household, display_name: w.services.columnCrypto.seal('household_members', 'display_name', 'member-child', 'Ravi Verma'), member_kind: 'dependent', relationship: 'son', adult_user_id: null });
  await w.members.replaceRead({ householdId: w.a.household, holdingId: w.group, documentId: w.linkedDocument, consentGrantId: 'consent-l', members: [{ rowKey: 'row-child', printedName: 'CHILD PLACEHOLDER', relationPrinted: 'son', listedConditions: null, insuredSince: '2019-04-01', page: 1, blockIndex: 1 }] });
  await w.handle.pool.query("UPDATE holding_members SET state = 'confirmed', member_id = 'member-child' WHERE row_key = 'row-child'");
  await w.handle.pool.query("UPDATE household_members SET relationship = 'self' WHERE id = $1", [w.a.member]);
}

// The owner confirms a value printed in the linked document, then unlinks it: the confirmed fact stays and still cites that document.
async function confirmThenUnlink(w) {
  const factId = await w.printed(w.group, w.linkedDocument, 'copay_percent', { bp: 2000 }, 'Co-payment: 20%');
  const pipeline = w.services.holdingPipelineRepository;
  const holding = await pipeline.getHolding({ householdId: w.a.household, holdingId: w.group });
  await pipeline.confirmReading({ holding, factId, adultId: w.a.adult });
  await pipeline.unlinkDocument({ householdId: w.a.household, holdingId: w.group, documentId: w.linkedDocument });
}

test('a claim answer goes with the document behind a confirmed reading, linked or not', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  await confirmThenUnlink(w);
  const { threadId, text } = await w.askClaim();
  assert.match(text, /18,000/, 'the answer used the confirmed 20% co-payment');
  await w.eraseDocument(w.linkedDocument);
  assert.equal(await w.threadExists(threadId), false);
});

test('the document behind a confirmed reading goes while the answer is prepared: nothing is stored', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  await confirmThenUnlink(w);
  const threadId = await w.newThread();
  w.beforeStore(() => w.eraseDocument(w.linkedDocument));
  await w.ask(threadId);
  assert.equal(await w.storedTurns(threadId), 0);
});

test('a claim card that asks back goes with the declaration that shaped it', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const plain = (await w.askClaim()).text;
  const declaration = await declare(w);
  const { threadId, text } = await w.askClaim();
  assert.notEqual(text, plain, 'the declaration changed the answer');
  await removeDeclaration(w, declaration);
  assert.equal(await w.threadExists(threadId), false);
});

test('a claim card with no known patient goes with a declaration, and with a member, it weighed', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  await w.eraseDocument(w.retailDocument);
  await addChild(w);
  await w.printed(w.group, w.a.document, 'waiting_ped', { days: 3650 }, 'Pre-existing diseases waiting period: 120 months');
  const question = 'Which policy should I claim from for a cataract surgery? The bill is Rs 90,000';
  const plain = await w.askClaim(question);
  assert.ok((await w.traceOf(plain.threadId)).chunk_ids.includes('member:member-child'), 'the people on the policy are named');
  const declaration = await declare(w, { declaredToInsurer: true });
  const { threadId, text } = await w.askClaim(question);
  assert.notEqual(text, plain.text, 'the declaration changed the answer');
  await removeDeclaration(w, declaration);
  assert.equal(await w.threadExists(threadId), false);
  assert.equal(await w.threadExists(plain.threadId), true, 'the answer given before the declaration stays');
});

test('a declaration that is not a health condition leaves the claim answer', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const declaration = await declare(w, { kind: 'occupation', label: 'Teacher', declaredToInsurer: true });
  const { threadId } = await w.askClaim();
  await removeDeclaration(w, declaration);
  assert.equal(await w.threadExists(threadId), true);
});

test('an owner-set policy type rests on every profile consent, however many there are', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  for (let i = 0; i < 205; i += 1) await w.insertGrant(`profile-${i}`, 'profile_intake');
  const { threadId } = await w.askClaim();
  assert.equal(await w.storedTurns(threadId), 2);
  await w.revoke('profile-7');
  assert.equal(await w.threadExists(threadId), false);
});

test('a payment, a declaration or a member that goes while an answer is prepared refuses it', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  await addChild(w);
  const declaration = await declare(w);
  const payment = (await w.premiums.recordPayment({ householdId: w.a.household, adultId: w.a.adult, holdingId: w.retail, amountPaise: 100_000, paidOn: '2026-01-01', consentGrantId: w.profileGrant })).id;
  for (const gone of [
    () => w.premiums.deletePayment({ householdId: w.a.household, adultId: w.a.adult, paymentId: payment }),
    () => removeDeclaration(w, declaration),
    () => w.householdApp.deleteMember({ householdId: w.a.household, actorAdultId: w.a.adult, memberId: 'member-child' }),
  ]) {
    const threadId = await w.newThread();
    w.beforeStore(gone);
    await w.ask(threadId, 'What is my sum insured?');
    assert.equal(await w.storedTurns(threadId), 0);
    await w.ask(threadId, 'What is my sum insured?');
    assert.equal(await w.storedTurns(threadId), 2);
  }
});

const hideTable = async (w, table) => {
  await w.handle.pool.query(`ALTER TABLE ${table} RENAME TO ${table}_gone`);
  return () => w.handle.pool.query(`ALTER TABLE ${table}_gone RENAME TO ${table}`);
};

test('premium dues that cannot be read do not refuse the turn: it is answered and stored', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  await hideTable(w, 'premium_dues');
  const threadId = await w.newThread();
  const out = await w.ask(threadId, 'What is my sum insured?');
  assert.equal(out.some(([event]) => event === 'error'), false);
  assert.match(w.textOf(out), /10,00,000/);
  assert.equal(await w.storedTurns(threadId), 2);
});

test('another source table that cannot be read refuses the turn with a coded, retryable error and stores nothing', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  for (const table of ['premium_payments', 'member_declarations', 'holding_documents', 'document_uploads']) {
    const threadId = await w.newThread();
    const restore = await hideTable(w, table);
    const error = await w.ask(threadId).then(() => assert.fail(`${table}: the turn was not refused`), caught => caught);
    const { status, body } = errorResponse(error);
    assert.deepEqual({ status, body }, { status: 503, body: { error: { code: 'DATABASE_UNAVAILABLE', message: 'The database is temporarily unavailable. Try again later.' } } }, table);
    assert.deepEqual({ ...ANALYSIS_ERROR_CODES[body.error.code] }, { httpStatus: 503, category: 'capacity', retryable: true });
    assert.equal(await w.storedTurns(threadId), 0, table);
    await restore();
    await w.ask(threadId);
    assert.equal(await w.storedTurns(threadId), 2, table);
  }
});

test('a source table that stops being readable before the store step: coded error, nothing shown or stored', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const threadId = await w.newThread();
  w.beforeStore(() => hideTable(w, 'premium_payments'));
  const out = await w.ask(threadId);
  assert.deepEqual(out.filter(([event]) => ['answer', 'delta', 'error', 'done'].includes(event)), [['error', { code: 'CHAT_TURN_FAILED' }]]);
  assert.equal(ANALYSIS_ERROR_CODES.CHAT_TURN_FAILED.retryable, true);
  assert.equal(await w.storedTurns(threadId), 0);
});

// Answers stored before their sources were recorded: the trace holds no document or consent, and it cannot be updated.
const storedEarlier = async w => {
  const repository = w.services.chatRepository;
  const append = repository.appendExchange;
  repository.appendExchange = input => append.call(repository, { ...input, sources: null, trace: { ...input.trace, claimAnswer: false } });
  try {
    const answer = await w.askClaim();
    assert.equal((await w.traceOf(answer.threadId)).chunk_ids.some(id => /^(doc|grant):/.test(id)), false, 'the older trace names no source');
    return answer;
  } finally { repository.appendExchange = append; }
};
const declareCondition = (w, extra = {}) => w.services.declarations.create({ householdId: w.a.household, adultId: w.a.adult, memberId: w.a.member, kind: 'pre_existing_disease', label: 'Asthma', declaredToInsurer: false, consentGrantId: w.profileGrant, ...extra });
const correct = (w, declarationId) => w.services.declarations.update({ householdId: w.a.household, adultId: w.a.adult, declarationId, label: 'Asthma', declaredToInsurer: true, consentGrantId: w.profileGrant });

for (const [name, remove] of [
  ['a linked document is erased', w => w.eraseDocument(w.linkedDocument)],
  ['profile consent is withdrawn', w => w.revoke(w.profileGrant)],
  ['the linked document\'s consent is withdrawn', w => w.revoke('consent-l')],
  ['a declared condition is corrected', (w, declaration) => correct(w, declaration.id)],
  ['a declared condition is removed', (w, declaration) => w.services.declarations.delete({ householdId: w.a.household, adultId: w.a.adult, declarationId: declaration.id })],
]) {
  test(`a claim answer stored before sources were recorded is removed when ${name}`, opts, async t => {
    const w = await claimWorld(await freshDatabase(t));
    const declaration = await declareCondition(w);
    const { threadId, text } = await storedEarlier(w);
    assert.match(text, LIMIT);
    await remove(w, declaration);
    assert.equal(await w.threadExists(threadId), false);
  });
}

test('an older claim answer stays when analytics consent is withdrawn or a non-health declaration is removed', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  await w.insertGrant('consent-analytics', 'analytics');
  const other = await declareCondition(w, { kind: 'other', label: 'Lives in Pune' });
  const { threadId } = await storedEarlier(w);
  await w.revoke('consent-analytics');
  await w.services.declarations.delete({ householdId: w.a.household, adultId: w.a.adult, declarationId: other.id });
  assert.equal(await w.threadExists(threadId), true);
});

test('an answer is not stored when a declared condition was corrected while it was being prepared', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  const declaration = await declareCondition(w);
  const threadId = await w.newThread();
  w.beforeStore(() => correct(w, declaration.id));
  const out = await w.ask(threadId);
  assert.equal(await w.storedTurns(threadId), 0);
  assert.equal(out.some(([event]) => event === 'answer' || event === 'delta'), false, 'nothing was shown');
});

test('an answer that says a second policy\'s wait is not confirmed is removed with that policy\'s document', opts, async t => {
  const w = await claimWorld(await freshDatabase(t));
  await w.printed(w.retail, w.retailDocument, 'waiting_specific', { days: 3650, original: [{ amount: 10, unit: 'year' }] }, 'Cataract waiting period: 10 years', 'cataract');
  const { threadId, text } = await w.askClaim();
  assert.match(text, /I could not confirm that the waiting period on your personal policy is over/);
  const trace = await w.traceOf(threadId);
  assert.ok(trace.holding_ids.includes(w.retail) && trace.chunk_ids.includes(`doc:${w.retailDocument}`), 'the unproven policy and its document are recorded');
  await w.eraseDocument(w.retailDocument);
  assert.equal(await w.threadExists(threadId), false);
});
