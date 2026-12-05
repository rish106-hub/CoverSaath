import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { InsurerReplyRepository, INSURER_REPLY_HOUSEHOLD_LIMIT, normaliseQuestion } from '../src/backend/repositories/insurer-reply-repository.js';
import { maskReplyText, pickTopicKeys, assertSafeToStore, MASK_MARKER } from '../src/features/insurer-reply/index.js';
import { containsIdentifier } from '../src/features/chat-answer-guard/index.js';

// Insurer reply store (T425a, migration 083, ADR 0047): sealed storage, masking, owner-only access, matching and immutability.
// Erasure paths are proved in tests/household-memory-erasure.test.mjs and tests/data-erasure-proof.test.mjs. Synthetic data only.

const opts = postgresTestOptions();
const code = expected => error => { assert.equal(error.code, expected, `${error.code}: ${error.message}`); return true; };

// --- Masking (pure) ---

const MASK_CASES = [
  ['e-mail address', 'Write to care.desk@insurer-example.test for help.', ['care.desk@insurer-example.test']],
  ['10-digit mobile number', 'Call 9876543210 now.', ['9876543210']],
  ['mobile number with spaces', 'Call 98765 43210 now.', ['98765 43210']],
  ['mobile number with +91 and hyphens', 'Call +91-98765-43210 now.', ['98765-43210']],
  ['toll-free number', 'Helpline 1800 123 4567 is open.', ['1800 123 4567']],
  ['Aadhaar-like 12 digits', 'Id 1234 5678 9012 was used.', ['1234 5678 9012']],
  ['Luhn card number', 'Card 4111 1111 1111 1111 was charged.', ['4111 1111 1111 1111']],
  ['PAN', 'PAN is ABCDE1234F on file.', ['ABCDE1234F']],
  ['policy number with letters and digits', 'Policy P0123456789 is active.', ['P0123456789']],
  ['claim number with slashes', 'Claim CL/2026/00456 is open.', ['CL/2026/00456']],
  ['ticket number with hyphen', 'Ticket TKT-445566 was raised.', ['TKT-445566']],
  ['six digits after code', 'Your code 123456 is valid.', ['123456']],
  ['six digits before otp', 'Use 654321 as your otp today.', ['654321']],
  ['PIN code in a signature', 'Pin code 400051', ['400051']],
  ['PIN code one word', 'pincode: 560001', ['560001']],
];

const KEEP_CASES = ['Rs 5,00,000', 'Rs.50000', 'INR50000', 'Excl18', '12/03/2026', '30 days', 'Rs 500000'];

for (const [name, input, gone] of MASK_CASES) {
  test(`masking removes ${name}`, () => {
    const { text, maskedCount } = maskReplyText(input);
    for (const value of gone) assert.ok(!text.includes(value), `${value} survived in: ${text}`);
    assert.ok(text.includes(MASK_MARKER) && maskedCount >= 1);
    assert.equal(containsIdentifier(text), false);
  });
}

test('masking keeps every must-keep row', () => {
  for (const value of KEEP_CASES) {
    const { text, maskedCount } = maskReplyText(`The limit is ${value} as printed.`);
    assert.ok(text.includes(value), `${value} was removed: ${text}`);
    assert.equal(maskedCount, 0, value);
  }
});

test('an ordinary signature block never makes a paste impossible, and the output is clean', () => {
  const signatures = [
    'Regards,\nPriya Sharma\nCustomer Care\nHelpline 1800 123 4567\nMumbai, Pin code 400051\nRef No ABC12345678',
    'Thanks,\nTeam Claims\nPhone: +91 98765 43210\nEmail: claims@insurer-example.test\nPolicy HLT-2026-998877',
    'Warm regards\nA. Kumar | Mobile 9876543210 | Fax 022-12345678 | Bengaluru 560001',
    'Your claim is covered up to Rs 5,00,000 under Excl18 after 30 days from 12/03/2026. OTP 123456 must not be shared.',
  ];
  for (const input of signatures) {
    const { text } = maskReplyText(input);
    assert.equal(containsIdentifier(text), false, text);
    assert.doesNotMatch(text, /\b18(?:00|60)(?:[\s-]?\d){6,7}\b|(?:\+?91[\s-]?)?\b[6-9](?:[\s-]?\d){9}\b|[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  }
});

test('the last pass masks leftover six-digit runs; text that is still unsafe is refused with INSURER_REPLY_UNSAFE', () => {
  const second = maskReplyText('code 111111 then code 222222 and later 333333 code');
  assert.equal(containsIdentifier(second.text), false);
  // No input shape slips past the digit-run pass any more, so the refusal is proved on the guard itself: raw identifier-bearing text is refused.
  for (const raw of ['Call 9876543210', 'Aadhaar 1234 5678 9012', 'PAN ABCDE1234F is mine', 'mail a@b.example.test', 'code 123456']) {
    assert.throws(() => assertSafeToStore(raw), code('INSURER_REPLY_UNSAFE'), raw);
  }
  assert.doesNotThrow(() => assertSafeToStore('The cap is Rs 5,00,000 after 30 days.'));
});

// Fix round 1 (review of 0750959). Every row fires on the case it targets; the keep rows must stay untouched.
const MUST_MASK = [
  ['dot-separated mobile number', 'Phone 98765.43210', /\d/],
  ['double-space mobile number', 'Call 98765  43210', /\d/],
  ['Devanagari digits mobile number', 'phone \u096F\u096E\u096D\u096C\u096B\u096A\u0969\u0968\u0967\u0966', /\p{Nd}/u],
  ['Devanagari digits Aadhaar-like', 'Aadhaar \u0967\u0968\u0969\u096A \u096B\u096C\u096D\u096E \u096F\u0966\u0967\u0968', /\p{Nd}/u],
  ['PIN with a space inside the digits', 'Pin: 400 051', /\d/],
  ['slash-joined reference number', '4016/12345678/00/000', /\d/],
  ['mobile number split by a line break', 'Phone 98765\n43210', /\d/],
];
for (const [name, input, leftover] of MUST_MASK) {
  test(`fix1 must-mask: ${name}`, () => {
    let text = null;
    try { ({ text } = maskReplyText(input)); } catch (error) { assert.equal(error.code, 'INSURER_REPLY_UNSAFE'); return; }
    assert.doesNotMatch(text, leftover, text);
    assert.ok(text.includes(MASK_MARKER));
  });
}
test('fix1 must-mask: a slash-joined reference number goes whole', () => {
  assert.equal(maskReplyText('4016/12345678/00/000').text, MASK_MARKER);
});

const MUST_KEEP = ['2026-03-12', '12-03-2026', '12.03.2026', '12-Mar-2026', '12 March 2026', 'Sum insured 10000000', 'Rs 5,00,000', 'Rs.50000', 'INR50000', 'Excl18', '12/03/2026', '30 days', 'Rs 500000'];
for (const value of MUST_KEEP) {
  test(`fix1 must-keep: ${value}`, () => {
    const { text, maskedCount } = maskReplyText(`The cover shows ${value} as printed.`);
    assert.ok(text.includes(value), `${value} was changed: ${text}`);
    assert.equal(maskedCount, 0);
  });
}
test('fix1: a 10-digit run after a currency word is still masked (the amount allowance stops at 9 digits)', () => {
  assert.doesNotMatch(maskReplyText('Rs 9876543210 is the number').text, /\d/);
  assert.doesNotMatch(maskReplyText('Sum insured 12345678901').text, /\d/);
});

test('empty, non-text and over-long replies are INVALID_REQUEST', () => {
  for (const bad of ['', '   ', null, 5, 'a'.repeat(4001)]) assert.throws(() => maskReplyText(bad), code('INVALID_REQUEST'));
  assert.ok(maskReplyText('a'.repeat(4000)).text.length === 4000);
});

test('pickTopicKeys takes primary keys, else fact keys, registry-shaped, unique and at most 8', () => {
  assert.deepEqual(pickTopicKeys({ primaryKeys: ['room_rent_limit', 'room_rent_limit', 'Bad Key'], factKeys: ['waiting_period'] }), ['room_rent_limit']);
  assert.deepEqual(pickTopicKeys({ primaryKeys: [], factKeys: ['waiting_period', 'x'] }), ['waiting_period']);
  assert.deepEqual(pickTopicKeys({ primaryKeys: Array.from({ length: 12 }, (_, i) => `topic_${i}x`) }).length, 8);
  assert.deepEqual(pickTopicKeys(), []);
});

test('normaliseQuestion folds case, spacing and trailing punctuation only', () => {
  assert.equal(normaliseQuestion('  Is  Cataract COVERED?! '), 'is cataract covered');
  assert.notEqual(normaliseQuestion('is cataract covered'), normaliseQuestion('is cataract covered after 2 years'));
});

// --- Store (PostgreSQL) ---

async function world(t) {
  const fresh = await freshDatabase(t);
  const { handle, services, db } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  a.profileGrant = 'pi-a';
  await insert(handle.pool, 'consent_grants', { id: a.profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-pi-a', consent_grant_id: a.profileGrant, resource_type: 'profile_field', action: 'collect', data_category: 'health_or_policy_content', recipient: null });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const thread = await services.chatRepository.createThread({ householdId: a.household, adultId: a.adult });
  const exchange = await services.chatRepository.appendExchange({
    householdId: a.household, threadId: thread.id, user: { text: 'synthetic question' },
    assistant: { text: 'synthetic answer', intent: 'memory', answerSource: 'deterministic' }, trace: { mode: 'facts_only', holdingIds: [holding.id] },
  });
  const replies = new InsurerReplyRepository(db, { households: services.households, audit: services.audit });
  const base = { householdId: a.household, adultId: a.adult, holdingId: holding.id, topicKeys: ['room_rent_limit'], question: 'Is room rent capped?', replyText: 'The room rent cap is 1% of the sum insured.', consentGrantId: a.profileGrant };
  return { ...fresh, a, b, holding, thread, exchange, replies, base };
}

test('a stored reply is sealed at rest, masked, and opened only by the repository', opts, async t => {
  const s = await world(t);
  const saved = await s.replies.create({ ...s.base, sourceTurnId: s.exchange.assistantTurnId, replyText: 'Cap is 1%. Write to desk@insurer-example.test, policy P0123456789.', receivedOn: '2026-12-01' });
  assert.equal(saved.replyText, `Cap is 1%. Write to ${MASK_MARKER}, policy ${MASK_MARKER}.`);
  assert.equal(saved.maskedCount, 2);
  assert.equal(saved.provenance, 'user_pasted');
  assert.equal(saved.status, 'extracted_unverified');
  assert.equal(saved.question, 'Is room rent capped?');
  const raw = (await s.handle.pool.query('SELECT * FROM insurer_replies WHERE id = $1', [saved.id])).rows[0];
  assert.match(raw.question_enc, /^enc2\./);
  assert.match(raw.reply_text_enc, /^enc2\./);
  assert.ok(!JSON.stringify(raw).includes('Cap is 1%') && !JSON.stringify(raw).includes('room rent capped') && !JSON.stringify(raw).includes('insurer-example'));
  assert.equal(raw.masked_count, 2);
  assert.deepEqual(raw.topic_keys, ['room_rent_limit']);
});

test('an invalid reply writes nothing, a reply of 4000 characters is accepted and a mobile number is stored masked', opts, async t => {
  const s = await world(t);
  await assert.rejects(s.replies.create({ ...s.base, replyText: 'a'.repeat(4001) }), code('INVALID_REQUEST'));
  assert.equal(Number((await s.db.one('SELECT count(*) AS n FROM insurer_replies')).n), 0);
  await s.replies.create({ ...s.base, replyText: 'a'.repeat(4000) });
  const masked = await s.replies.create({ ...s.base, replyText: 'Phone 98765.43210 and \u096F\u096E\u096D\u096C\u096B\u096A\u0969\u0968\u0967\u0966' });
  assert.doesNotMatch(masked.replyText, /\p{Nd}/u);
  assert.equal(Number((await s.db.one('SELECT count(*) AS n FROM insurer_replies')).n), 2);
});

test('fix1 F3: member ids are stored without the member: prefix, and an id with a colon is refused', opts, async t => {
  const s = await world(t);
  const saved = await s.replies.create({ ...s.base, memberIds: [`member:${s.a.member}`] });
  assert.deepEqual(saved.memberIds, [s.a.member]);
  await assert.rejects(s.replies.create({ ...s.base, memberIds: ['decl:x1'] }), code('INSURER_REPLY_INVALID'));
  await assert.rejects(s.replies.create({ ...s.base, memberIds: ['member:member:x'] }), code('INSURER_REPLY_INVALID'));
  await assert.rejects(s.handle.pool.query("UPDATE insurer_replies SET member_ids = '{a:b}'"), /immutable/);
  assert.equal((await s.replies.list({ householdId: s.a.household, adultId: s.a.adult })).length, 1);
});

test('consent: no grant, a revoked grant and another adult\'s grant all refuse the write and leave no row', opts, async t => {
  const s = await world(t);
  await assert.rejects(s.replies.create({ ...s.base, consentGrantId: 'no-such-grant' }), code('CONSENT_REQUIRED'));
  await assert.rejects(s.replies.create({ ...s.base, consentGrantId: s.a.consent }), code('CONSENT_REQUIRED'));
  await s.services.consents.revoke({ grantId: s.a.profileGrant, revokedByAdultId: s.a.adult, reason: 'test' });
  await assert.rejects(s.replies.create(s.base), code('CONSENT_REQUIRED'));
  assert.equal(Number((await s.db.one('SELECT count(*) AS n FROM insurer_replies')).n), 0);
});

test('owner only: a stranger and a non-owner member get a 404, and a foreign holding is refused', opts, async t => {
  const s = await world(t);
  const memberAdult = 'adult-member-a';
  await insert(s.handle.pool, 'adult_users', { id: memberAdult });
  await insert(s.handle.pool, 'household_roles', { id: 'role-member-a', household_id: s.a.household, adult_user_id: memberAdult, role: 'member' });
  await assert.rejects(s.replies.create({ ...s.base, adultId: s.b.adult }), code('HOUSEHOLD_NOT_FOUND'));
  await assert.rejects(s.replies.create({ ...s.base, adultId: memberAdult }), code('INSURER_REPLY_NOT_FOUND'));
  await assert.rejects(s.replies.list({ householdId: s.a.household, adultId: memberAdult }), code('INSURER_REPLY_NOT_FOUND'));
  const bHolding = await s.services.policyHoldings.create({ householdId: s.b.household, adultId: s.b.adult, documentId: s.b.document, kind: 'retail_health', policyId: s.b.policy });
  await assert.rejects(s.replies.create({ ...s.base, holdingId: bHolding.id }), code('INSURER_REPLY_NOT_FOUND'));
  const saved = await s.replies.create(s.base);
  await assert.rejects(s.replies.delete({ householdId: s.a.household, adultId: memberAdult, replyId: saved.id }), code('INSURER_REPLY_NOT_FOUND'));
  await assert.rejects(s.replies.delete({ householdId: s.b.household, adultId: s.b.adult, replyId: saved.id }), code('INSURER_REPLY_NOT_FOUND'));
  assert.equal((await s.replies.latestFor({ householdId: s.a.household, adultId: memberAdult, holdingId: s.holding.id, topicKeys: ['room_rent_limit'] })), null);
});

test('a row is immutable: UPDATE is refused, but deleting the source turn keeps the reply with a null turn', opts, async t => {
  const s = await world(t);
  const saved = await s.replies.create({ ...s.base, sourceTurnId: s.exchange.assistantTurnId });
  await assert.rejects(s.handle.pool.query("UPDATE insurer_replies SET masked_count = 9 WHERE id = $1", [saved.id]), /insurer reply is immutable/);
  await assert.rejects(s.handle.pool.query("UPDATE insurer_replies SET source_turn_id = NULL, masked_count = 9 WHERE id = $1", [saved.id]), /insurer reply is immutable/);
  await s.handle.pool.query('DELETE FROM chat_threads WHERE id = $1', [s.thread.id]);
  const after = await s.replies.list({ householdId: s.a.household, adultId: s.a.adult });
  assert.equal(after.length, 1);
  assert.equal(after[0].sourceTurnId, null);
  assert.equal(after[0].replyText, saved.replyText);
});

test('a second paste for the same turn replaces the first only when asked; otherwise the unique index refuses it', opts, async t => {
  const s = await world(t);
  const first = await s.replies.create({ ...s.base, sourceTurnId: s.exchange.assistantTurnId, replyText: 'First reply text.' });
  await assert.rejects(s.replies.create({ ...s.base, sourceTurnId: s.exchange.assistantTurnId, replyText: 'Second reply text.' }), code('INSURER_REPLY_DUPLICATE'));
  const second = await s.replies.create({ ...s.base, sourceTurnId: s.exchange.assistantTurnId, replyText: 'Second reply text.', replaceSourceTurn: true });
  assert.notEqual(second.id, first.id);
  const list = await s.replies.list({ householdId: s.a.household, adultId: s.a.adult });
  assert.deepEqual(list.map(row => row.replyText), ['Second reply text.']);
});

test('the 51st reply of a household is refused with INSURER_REPLY_LIMIT, and a replacement at the limit still works', opts, async t => {
  const s = await world(t);
  for (let i = 0; i < INSURER_REPLY_HOUSEHOLD_LIMIT - 1; i += 1) await s.replies.create({ ...s.base, replyText: `Reply number ${i}.` });
  await s.replies.create({ ...s.base, sourceTurnId: s.exchange.assistantTurnId });
  await assert.rejects(s.replies.create(s.base), code('INSURER_REPLY_LIMIT'));
  await s.replies.create({ ...s.base, sourceTurnId: s.exchange.assistantTurnId, replaceSourceTurn: true });
  assert.equal(Number((await s.db.one('SELECT count(*) AS n FROM insurer_replies')).n), INSURER_REPLY_HOUSEHOLD_LIMIT);
});

test('latestFor: shared topic key, same holding, newest first; keyless turns need the exact normalised question', opts, async t => {
  const s = await world(t);
  const keyed = await s.replies.create({ ...s.base, topicKeys: ['room_rent_limit', 'waiting_period'], replyText: 'Keyed reply.' });
  const keyless = await s.replies.create({ ...s.base, topicKeys: [], question: 'Does my plan cover dental?', replyText: 'Keyless reply.' });
  const find = args => s.replies.latestFor({ householdId: s.a.household, adultId: s.a.adult, holdingId: s.holding.id, ...args });
  assert.equal((await find({ topicKeys: ['waiting_period'] })).id, keyed.id);
  assert.equal(await find({ topicKeys: ['other_topic'] }), null);
  assert.equal((await find({ topicKeys: [], question: '  DOES my plan   cover dental ' })).id, keyless.id);
  assert.equal(await find({ topicKeys: [], question: 'Does my plan cover dental treatment abroad?' }), null);
  assert.equal(await find({ topicKeys: [], question: 'Does my plan' }), null);
  assert.equal(await find({ topicKeys: [], question: '' }), null);
  assert.equal(await s.replies.latestFor({ householdId: s.a.household, adultId: s.a.adult, holdingId: 'holding-b', topicKeys: ['room_rent_limit'] }), null);
  const newer = await s.replies.create({ ...s.base, topicKeys: ['waiting_period'], replyText: 'Newer keyed reply.' });
  assert.equal((await find({ topicKeys: ['waiting_period'] })).id, newer.id);
});

test('delete removes the row; audit events are counts only and never hold reply or question text', opts, async t => {
  const s = await world(t);
  const saved = await s.replies.create({ ...s.base, replyText: 'Distinctive audit probe text.', question: 'Distinctive audit probe question?' });
  assert.deepEqual(await s.replies.delete({ householdId: s.a.household, adultId: s.a.adult, replyId: saved.id }), { deleted: true });
  assert.equal((await s.replies.list({ householdId: s.a.household, adultId: s.a.adult })).length, 0);
  const events = await s.db.many("SELECT action, event_payload_json FROM audit_events WHERE household_id = ? AND resource_type = 'insurer_reply' ORDER BY id", [s.a.household]);
  assert.deepEqual(events.map(event => event.action), ['insurer_reply.created', 'insurer_reply.deleted']);
  assert.ok(!JSON.stringify(events).includes('probe'));
});
