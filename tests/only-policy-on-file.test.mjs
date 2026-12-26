// #844: "This is the only policy on file" is said only when every policy the household has was read and there is exactly one. A chat thread tied to one
// policy, a policy still being read, and a policy document with no holding yet must not hide a second policy from a claim-route answer.
// Real chat service, real claim-route port, engine and card, over the offline harness: no database, model or network. Synthetic data only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { createClaimRoutePort } from '../src/backend/services/claim-route-port.js';
import { chatAnswersOf } from '../src/features/insurance-rules/claim-inputs.js';

const A = 'hold-quality';
const B = 'hold-b';
const TODAY = '2026-12-26';
const clock = `${TODAY}T10:00:00.000Z`;
const members = [['m-ravi', 'self', 'Ravi Verma'], ['m-asha', 'spouse', 'Asha Verma']].map(([id, relationship, display_name]) => ({ id, relationship, display_name }));
const memberRows = holdingId => members.map(({ id }) => ({ id: `${holdingId}-${id}`, holdingId, memberId: id, state: 'confirmed', page: 2, insuredSince: '2015-06-01', ageBand: '31-45', listedConditions: null, conditionsAnsweredAt: '2026-11-01T00:00:00.000Z' }));
const fact = (factKey, value, quote) => ({ factKey, scopeKey: '', value, page: 1, quote });
const PLAIN = [
  fact('sum_insured', { amountMinor: 100000000 }, 'Sum insured: Rs 10,00,000'), fact('start_date', { iso: '2026-04-01' }, 'Start date: 01/04/2026'),
  fact('copay_percent', { bp: 0 }, 'Co-payment: 0%'), fact('deductible', { amountMinor: 0 }, 'Deductible: Rs 0'),
];
// A maternity wait longer than the time insured, so it cannot be shown to be over.
const WAIT = [...PLAIN, fact('waiting_maternity', { days: 5475, original: [{ amount: 15, unit: 'year' }] }, 'Maternity waiting period: 15 years')];
const at = '2026-11-01T10:00:00.000Z';
const storedHolding = (id, kind) => ({
  id, kind, kindSource: 'owner', claimPrimary: null, memberRows: members.map(({ id: memberId }) => ({ memberId, insuredSince: '2015-06-01' })),
  facts: PLAIN.slice(0, 2).map(({ factKey, value }) => ({ factKey, value, status: 'extracted_unverified', sourceTier: 'own_pdf', quote: null })),
  answers: { claim_used_this_year: { value: false, createdAt: at }, ncb_on_claim: { value: 'kept', createdAt: at } }, cashlessList: [{ ref: 'name:city care hospital', cashless: true }], directoryCashless: null,
});
// The owner's stored claim answers for every policy, as the production port reads them.
const answeredPort = holdings => createClaimRoutePort({
  claimInputs: { async chatAnswersFor({ asOf }) { return { ...chatAnswersOf({ asOf, holdings, household: { answers: { claim_priority: 'money', claim_cash_comfort: 'inr_50000' } } }), hospitalName: 'city care hospital' }; } },
  holdingMemberRepository: { async list({ holdingId }) { return { truncated: false, members: memberRows(holdingId) }; } },
  getDeclarations: () => ({ async list() { return { truncated: false, declarations: [] }; } }), clock: () => new Date(clock),
});

const ASKS = {
  firm: { facts: PLAIN, q: ["Which policy should I claim from for my wife's cataract surgery?", 'Which cover do I claim first for my wife\'s knee surgery, company or family floater?', 'Should I claim on my office cover or my personal policy?'] },
  wait: { facts: WAIT, q: ["Which policy should I claim from for my wife's delivery?", "Which of my policies should I use for wife's delivery?"] },
  answered: { facts: PLAIN, port: true, q: ["Which policy should I claim from for my wife's cataract surgery, bill 2 lakh?"] },
};
const WORLDS = {
  one: { holdingIds: [A] },
  one_thread: { holdingIds: [A], threadHolding: A },
  both: { holdingIds: [A, B] },
  thread_a: { holdingIds: [A, B], threadHolding: A },
  second_unread: { holdingIds: [A], onFile: { holdings: 2, documents: 0 } },
  thread_second_unread: { holdingIds: [A], threadHolding: A, onFile: { holdings: 2, documents: 0 } },
  document_only: { holdingIds: [A], onFile: { holdings: 1, documents: 1 } },
  count_fails: { holdingIds: [A], onFile: 'throw' },
  // The thread's own policy is not read yet, another one is: the answer must not be about the other one alone.
  thread_unread_other_read: { holdingIds: [B], threadHolding: A, onFile: { holdings: 2, documents: 0 } },
};
async function ask(kind, world, q, extra = {}) {
  const { facts, port } = ASKS[kind];
  const exchanges = [];
  const chat = createOfflineChat({
    mode: 'failure', taskAware: true, clock, env: { ...PROFILES['prod-2026-12-07'], CHAT_CLAIM_ROUTE_ENABLED: 'true', ...extra.env }, exchanges, factsByHolding: { [A]: facts, [B]: PLAIN },
    household: { members, rowsByHolding: { [A]: memberRows(A), [B]: memberRows(B) } }, ...WORLDS[world],
    ...(port ? { claimRouteInputs: answeredPort([storedHolding(A, 'retail_health'), ...((WORLDS[world].holdingIds.includes(B)) ? [storedHolding(B, 'group_health')] : [])]) } : {}), ...extra.options,
  });
  const { answer, error } = await chat.ask(q);
  assert.equal(error, null);
  return { text: answer.answer, lines: answer.answer.split('\n'), answer, trace: exchanges.at(-1)?.trace };
}
const shape = ({ answer }) => ({ text: answer.answer, status: answer.status, card: answer.card, sources: answer.sources });
const each = async (kinds, run) => { for (const kind of kinds) for (const q of ASKS[kind].q) await run(kind, q); };
const ALL = Object.keys(ASKS);

const ONLY = 'This is the only policy on file';
const NOT_ALL_READ = 'I could not check every policy on file, so I cannot say which one the claim goes to.';
const PART_ROUTE = 'I could not check every policy on file, so this covers only what I could read.';

// ---- must not change ----
test('one policy, read: the answers of main, word for word', async () => {
  for (const world of ['one', 'one_thread']) {
    await each(['firm'], async (kind, q) => assert.equal((await ask(kind, world, q)).lines[0], `${ONLY}, so the claim goes to it.`, `${world}: ${q}`));
    await each(['wait'], async (kind, q) => assert.ok((await ask(kind, world, q)).lines[0].startsWith(`${ONLY}, and whether it pays depends on the`), `${world}: ${q}`));
    await each(['answered'], async (kind, q) => assert.equal((await ask(kind, world, q)).lines[0], 'Claim this on your personal policy.', `${world}: ${q}`));
  }
});

test('two policies in a household thread: never called the only one, no "could not check" line', async () => {
  await each(ALL, async (kind, q) => { const { text } = await ask(kind, 'both', q); assert.equal(text.includes(ONLY), false, q); assert.equal(text.includes('could not check every policy'), false, q); });
});

test('claim route off: the count changes nothing', async () => {
  await each(ALL, async (kind, q) => {
    const env = { CHAT_CLAIM_ROUTE_ENABLED: 'false' };
    assert.deepEqual(shape(await ask(kind, 'second_unread', q, { env })), shape(await ask(kind, 'one', q, { env })), q);
  });
});

test('a question that is not about the route is the same with a second policy unread', async () => {
  for (const q of ['What is my sum insured?', 'Is there a deductible?']) assert.deepEqual(shape(await ask('firm', 'second_unread', q)), shape(await ask('firm', 'one', q)), q);
});

// ---- must change ----
test('a thread tied to policy A answers a route question as the household thread does', async () => {
  await each(ALL, async (kind, q) => {
    const tied = await ask(kind, 'thread_a', q);
    assert.deepEqual(shape(tied), shape(await ask(kind, 'both', q)), q);
    assert.equal(tied.text.includes(ONLY), false, q);
    // Erasure finds a stored answer by the holding ids of its trace, so both policies must be on it.
    assert.deepEqual([...tied.trace.holdingIds].sort(), [A, B].sort(), q);
  });
});

for (const world of ['second_unread', 'thread_second_unread', 'document_only', 'count_fails']) {
  test(`${world}: no "only policy", no policy named as the place to claim`, async () => {
    await each(['firm'], async (kind, q) => {
      const got = await ask(kind, world, q);
      const base = await ask(kind, 'one', q);
      assert.equal(got.lines[0], NOT_ALL_READ, q);
      assert.deepEqual(got.lines.slice(1), base.lines.slice(1), q);
    });
    await each(['wait'], async (kind, q) => {
      const got = await ask(kind, world, q);
      const base = await ask(kind, 'one', q);
      assert.equal(got.lines[0], base.lines[0].replace(`${ONLY}, and whether`, 'I could not check every policy on file. On the one I could read, whether'), q);
      assert.deepEqual(got.lines.slice(1), base.lines.slice(1), q);
      assert.equal(got.answer.card.verdict, base.answer.card.verdict, q);
    });
    await each(['answered'], async (kind, q) => {
      const got = await ask(kind, world, q);
      const base = await ask(kind, 'one', q);
      assert.deepEqual(got.lines, [PART_ROUTE, ...base.lines], q);
      assert.equal(got.answer.card.verdict, base.answer.card.verdict, q);
    });
  });
}

test('the thread\'s own policy is unread and another is read: the other one is not the answer', async () => {
  await each(ALL, async (kind, q) => {
    const { text } = await ask(kind, 'thread_unread_other_read', q);
    assert.equal(text.includes(ONLY), false, q);
    assert.ok(text.includes('could not check every policy on file') || text.startsWith('I need a few answers'), q);
  });
});

test('a member without fact access gets no route answer and the policies are not counted for them', async () => {
  await each(ALL, async (kind, q) => {
    const options = { mayReadFacts: false };
    assert.deepEqual(shape(await ask(kind, 'second_unread', q, { options })), shape(await ask(kind, 'one', q, { options })), q);
  });
});
