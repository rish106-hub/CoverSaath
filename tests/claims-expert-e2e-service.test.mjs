import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { SCENARIOS, AS_OF } from './fixtures/claims-expert/scenarios.mjs';
import { routeClaim } from '../src/features/insurance-rules/claim-route.js';
import { isClaimRouteQuestion } from '../src/features/insurance-rules/claim-route-question.js';
import { createClaimRoutePort } from '../src/backend/services/claim-route-port.js';

// G1: the claims-expert answer key (tests/fixtures/claims-expert/scenarios.mjs, 12 scenarios) asked as real "which policy should I claim from" questions
// through the REAL chat v1 service (chat-v1-service.js over the in-memory harness), in five phrasings each (plain, planned, Hinglish, typo, and with a
// `procedure` body). It exists because the engine tests (claim-route*.test.mjs) prove routeClaim on the key, but not that a question reaches the engine
// through the service gate, nor that the stored facts become the key's scenario. Synthetic data only (invented insurers and 'Hospital Hn' strings).
// Two tiers, so a failure points at one layer:
//   A (fake port): the port hands back the key's own scenario. Measures REACH: matcher, service gate, member resolution, card event.
//   B (real createClaimRoutePort): the key is written as stored holding facts, member rows and declarations, plus the owner's stored claim answers, and
//      the real adapter (buildClaimRouteScenario) rebuilds the scenario. Measures WIRING: does the rebuilt scenario route like the key?
// Failing rows are listed in KNOWN_GAPS and run as `todo`: they report but do not fail. They are measured results, never hidden. Nothing here changes
// product code. G1_WRITE_BASE=<dir> writes g1-base.json (every row) there, for the base report.

const PROD_FLAGS = Object.freeze(Object.fromEntries(['CHAT_ADMISSION_FOCUS_ENABLED', 'CHAT_CASE_RETRIEVAL_ENABLED', 'CHAT_CLAUSE_VERDICT_ENABLED', 'CHAT_CONTACT_MEMBERS_ENABLED',
  'CHAT_DEPENDS_CONTACT_ENABLED', 'CHAT_ENABLED', 'CHAT_LIMIT_DEPENDS_ENABLED', 'CHAT_MODEL_ENABLED', 'CHAT_PED_CONTEXT_ENABLED', 'CHAT_ROUTER_ENABLED', 'CHAT_VERDICT_ENABLED',
  'DOCUMENT_READBACK_ENABLED', 'FSS_HANDOFF_ENABLED', 'HOLDINGS_ENABLED', 'MEMORY_ENABLED', 'REFERENCE_DATA_ENABLED', 'REVIEWED_TERMS_ENABLED', 'POLICY_FACTS_ENABLED'].map(key => [key, 'true'])));
const ENV = Object.freeze({ ...PROD_FLAGS, CHAT_CLAIM_ROUTE_ENABLED: 'true' });
const DOCUMENT = 'doc-own-quality';
const PORT_DOCUMENT_HOLDING = 'hold-quality';

// Measured on the G2 branch (see g1-base.md, Known gaps): rows that do not yet pass, with their K-id. Each is a logged gap, not built in G2.
const KNOWN_GAPS = {
  'S1.en.B': 'K9 reasons_mismatch future-risk reason',
  'S1.proc.B': 'K9 reasons_mismatch future-risk reason',
  'S1.hi.B': 'K9 reasons_mismatch future-risk reason',
  'S1.typo.A': 'K1 matcher typo',
  'S1.typo.B': 'K1 matcher typo',
  'S1.body.A': 'K2 service_gate procedure body',
  'S1.body.B': 'K2 service_gate procedure body',
  'S2.typo.A': 'K1 matcher typo',
  'S2.typo.B': 'K1 matcher typo',
  'S2.body.A': 'K2 service_gate procedure body',
  'S2.body.B': 'K2 service_gate procedure body',
  'S3.typo.A': 'K1 matcher typo',
  'S3.typo.B': 'K1 matcher typo',
  'S3.body.A': 'K2 service_gate procedure body',
  'S3.body.B': 'K2 service_gate procedure body',
  'S4.en.B': 'K10 route computed, card not served',
  'S4.proc.B': 'K10 route computed, card not served',
  'S4.hi.B': 'K10 route computed, card not served',
  'S4.typo.A': 'K1 matcher typo',
  'S4.typo.B': 'K1 matcher typo',
  'S4.body.A': 'K2 service_gate procedure body',
  'S4.body.B': 'K2 service_gate procedure body',
  'S5.typo.A': 'K1 matcher typo',
  'S5.typo.B': 'K1 matcher typo',
  'S5.body.A': 'K2 service_gate procedure body',
  'S5.body.B': 'K2 service_gate procedure body',
  'S6.en.B': 'K10 route computed, card not served (also K5 room cap reason)',
  'S6.proc.B': 'K10 route computed, card not served (also K5 room cap reason)',
  'S6.hi.B': 'K10 route computed, card not served (also K5 room cap reason)',
  'S6.typo.A': 'K1 matcher typo',
  'S6.typo.B': 'K1 matcher typo',
  'S6.body.A': 'K2 service_gate procedure body',
  'S6.body.B': 'K2 service_gate procedure body',
  'S7.typo.A': 'K1 matcher typo',
  'S7.typo.B': 'K1 matcher typo',
  'S7.body.A': 'K2 service_gate procedure body',
  'S7.body.B': 'K2 service_gate procedure body',
  'S8.typo.A': 'K1 matcher typo',
  'S8.typo.B': 'K1 matcher typo',
  'S8.body.A': 'K2 service_gate procedure body',
  'S8.body.B': 'K2 service_gate procedure body',
  'S9.typo.A': 'K1 matcher typo',
  'S9.typo.B': 'K1 matcher typo',
  'S9.body.A': 'K2 service_gate procedure body',
  'S9.body.B': 'K2 service_gate procedure body',
  'S10.en.B': 'K10 route computed, card not served (also K4 exclusions reason)',
  'S10.proc.B': 'K10 route computed, card not served (also K4 exclusions reason)',
  'S10.hi.B': 'K10 route computed, card not served (also K4 exclusions reason)',
  'S10.typo.A': 'K1 matcher typo',
  'S10.typo.B': 'K1 matcher typo',
  'S10.body.A': 'K2 service_gate procedure body',
  'S10.body.B': 'K2 service_gate procedure body',
  'S11.typo.A': 'K1 matcher typo',
  'S11.typo.B': 'K1 matcher typo',
  'S11.body.A': 'K2 service_gate procedure body',
  'S11.body.B': 'K2 service_gate procedure body',
  'S12.typo.A': 'K1 matcher typo',
  'S12.typo.B': 'K1 matcher typo',
  'S12.body.A': 'K2 service_gate procedure body',
  'S12.body.B': 'K2 service_gate procedure body',
};
// G2 branch passing rows per tier (reached and route and reasons); the base was A 27, B 9. The score test fails if a tier falls below it.
const BASE_FLOOR = { A: 36, B: 24 };

// Lead ruling 2026-12-26 (#844): the key was written as if every joining date were known. The stored facts of these four scenarios print none, so tier B
// expects the answer below. The key itself (tests/fixtures/claims-expert/scenarios.mjs) and tier A keep the original label, repeated here in `original`.
const UPDATED_ANSWERS = Object.freeze({
  S2: {
    original: 'cover_then_balance c1, c2; group pays Rs 3,00,000, balance Rs 1,50,000, you pay Rs 0',
    why: 'no joining date is printed for the father, so the personal policy is not shown to pay the balance and no amount is called his own share',
    route: { kind: 'cover', coverIds: ['c1'] }, runnerUp: null, reasons: ['CASHLESS_HERE', 'SI_LEFT_LOW'],
    says: ['Claim on your group cover first.', 'the group cover pays Rs 3,00,000.', 'Your personal policy may pay the remaining Rs 1,50,000 if the patient has been on it since it began; I could not see the joining date, so check that before you pay it yourself.'],
    never: /you pay Rs|keeps the most money/,
  },
  S3: {
    original: 'ask_first; could you pay this bill yourself without strain?',
    why: 'the personal policy started 2025-02 and may be a renewal, so its wait is not shown to run and no firm "none pays" is given',
    needs: 'open_wait@c2',
    says: ['Which policy to claim on depends on the waiting period for pre-existing diseases on your personal policy', '1 February 2028', 'Your group cover does not cover this family member.'],
    never: /^(?:Claim|Pay)|None of your covers pays/m,
  },
  S7: {
    original: 'cover c1, other option c2; pays Rs 2,50,000, bonus kept Rs 1,00,000',
    why: 'no joining date is printed, so the personal policy is named with that condition and its bonus is not called kept; this data prints no row to cite for an amount',
    // With no printed row to cite, the card is served with no amount and no rule result.
    noSource: true, route: { kind: 'cover', coverIds: ['c1'] }, runnerUp: null, reasons: ['GROUP_ENDS_SOON'],
    says: ['Claim this on your group cover.', 'Your personal policy may also pay if the patient has been on it since it began; I could not see the joining date.', 'Your group cover ends when you leave your job'],
    never: /you pay Rs|bonus kept|Any of your covers|Other option: claim this on your personal policy/,
  },
  S8: {
    original: 'cover c1; the personal policy cannot pay yet, the group cover has no waiting period, wait end date shown',
    why: 'the personal policy started 2025-04 and may be a renewal, so its wait is not shown to run; the zero wait of the group cover has no printed row in this data',
    route: { kind: 'cover', coverIds: ['c1'] }, reasons: ['CASHLESS_HERE', 'PRIORITY_MONEY'],
    says: ['Claim this on your group cover.', 'the group cover pays Rs 80,000', 'I could not confirm that the waiting period on your personal policy is over for this treatment, so check with the insurer before you count on it.'],
    never: /you pay Rs|cannot pay yet/,
  },
});

const VARIANTS = ['en', 'proc', 'hi', 'typo', 'body'];
const TIERS = ['A', 'B'];
const NAMES = ['Ravi', 'Asha', 'Kabir', 'Sunita', 'Ramesh', 'Meera'];
const TREAT = { dermatology: 'skin', cardiac: 'bypass', endocrine: 'diabetes', orthopaedic: 'fracture', digestive: 'hernia', joint_replacement: 'knee replacement', maternity: 'delivery', infectious_disease: 'dengue', cosmetic: 'cosmetic' };
const REL = { spouse: "my wife's", father: "my father's", mother: "my mother's", self: 'my', son: "my son's" };
const OBJ = { spouse: 'my wife', father: 'my father', mother: 'my mother', self: 'me', son: 'my son' };
const HI = { spouse: 'meri wife ki', father: 'papa ki', mother: 'mummy ki', self: 'meri', son: 'mere bete ki' };
const ANSWER_KIND = { group: 'group_health', retail: 'retail_health', top_up: 'top_up', govt: 'govt_scheme' };
// Fact key to the cover term topic whose text is the printed quote of that fact (mirrors the adapter's TERM_TOPIC_BY_FACT_KEY, inverted).
const TOPIC_BY_FACT_KEY = { sum_insured: 'sum_insured', waiting_ped: 'ped_wait', waiting_maternity: 'category_wait', ncb_current: 'cumulative_bonus', room_rent_limit: 'room_cap', cashless_non_network: 'cashless' };

const holdingId = (row, cover) => `h-${row.id}-${cover.id}`;
// Months to the stored day count the adapter converts back (whole years, else 30-day months).
const daysOf = months => (months % 12 === 0 ? (months / 12) * 365 : months * 30);

function factsOf(cover) {
  const quoteFor = factKey => cover.terms.find(term => term.topic === TOPIC_BY_FACT_KEY[factKey])?.text;
  const withPlace = (factKey, value) => { const quote = quoteFor(factKey); return quote === undefined ? { factKey, value } : { factKey, value, page: 1, quote }; };
  const facts = [
    withPlace('sum_insured', { amountMinor: cover.sumInsuredInr * 100 }),
    { factKey: 'start_date', value: { iso: cover.coverStart } },
    withPlace('waiting_ped', { days: daysOf(cover.pedWaitMonths) }),
  ];
  if (cover.cumulativeBonusInr > 0) facts.push(withPlace('ncb_current', { bp: Math.round((cover.cumulativeBonusInr * 10000) / cover.sumInsuredInr) }));
  if (cover.copayPct > 0) facts.push(withPlace('copay_percent', { bp: cover.copayPct * 100 }));
  if (cover.roomCapInrPerDay != null) facts.push(withPlace('room_rent_limit', { amountMinor: cover.roomCapInrPerDay * 100 }));
  if (cover.deductibleInr > 0) facts.push(withPlace('deductible', { amountMinor: cover.deductibleInr * 100 }));
  const maternity = cover.waits.find(wait => wait.category === 'maternity');
  if (maternity) facts.push(withPlace('waiting_maternity', { days: daysOf(maternity.months) }));
  // A maternity claim is not routed on an unread wait, so a cover with no wait in the scenario states a zero-day one.
  else facts.push({ factKey: 'waiting_maternity', value: { days: 0 } });
  const cashless = quoteFor('cashless_non_network');
  if (cashless !== undefined) facts.push({ factKey: 'cashless_non_network', value: { text: 'reimbursement' }, page: 1, quote: cashless });
  return facts;
}

function householdOf(row) {
  const members = row.members.map((member, index) => ({ id: member.id, relationship: member.relation, display_name: NAMES[index] }));
  const rowsByHolding = Object.fromEntries(row.covers.map(cover => [holdingId(row, cover), cover.memberIds.map(memberId => ({
    id: `hm-${holdingId(row, cover)}-${memberId}`, holdingId: holdingId(row, cover), memberId, state: 'confirmed', page: 2, insuredSince: null, listedConditions: null,
  }))]));
  const declarations = row.members.flatMap(member => member.conditions.map((condition, index) => ({
    id: `decl-${member.id}-${index}`, memberId: member.id, kind: 'pre_existing_disease', label: condition.name, declaredToInsurer: condition.declaredToInsurer,
  })));
  return { members, rowsByHolding, declarations };
}

function questionOf(row, variant) {
  const relation = row.members.find(member => member.id === row.event.memberId).relation;
  const treatment = `${row.event.emergency ? 'emergency ' : ''}${TREAT[row.event.category]} treatment`;
  const bill = String(row.event.billInr);
  const en = `Which policy should I claim from for ${REL[relation]} ${treatment}? Bill is ${bill}.`;
  if (variant === 'en' || variant === 'body') return en;
  if (variant === 'proc') return `Planned ${treatment} for ${OBJ[relation]}, bill ${bill}, which cover should I use?`;
  if (variant === 'hi') return `${HI[relation]} ${treatment} ka bill ${bill} hai, kaunsi policy se claim karun?`;
  return `Which polcy should I clam from for ${REL[relation]} ${treatment}? Bill is ${bill}.`;
}

const labelsOf = row => new Map(row.covers.map(cover => [cover.id, `your ${cover.kind.replace('_', '-')} cover`]));
const wordingOf = row => row.covers.flatMap(cover => cover.terms.map(term => ({ ref: term.ref, documentId: DOCUMENT, page: 1, text: term.text, tier: 'own_pdf', holdingId: PORT_DOCUMENT_HOLDING })));

// Tier A: the i504 pattern, the port returns the key's scenario whatever it is asked.
function tierAPort(row) {
  const { expected: _expected, ...scenario } = row;
  const calls = [];
  return { calls, loads: [], port: { async load(input) { calls.push(input); return { kind: 'scenario', scenario, asOf: AS_OF, wording: wordingOf(row), labels: labelsOf(row), exclusionsRead: true }; } } };
}

// Tier B: the real port over a claimInputs stub holding the owner's stored claim answers for this row; every loaded result is recorded.
function tierBPort(row, house) {
  const covers = Object.fromEntries(row.covers.map(cover => [holdingId(row, cover), {
    kind: ANSWER_KIND[cover.kind], cashlessHere: cover.cashlessHere, siLeftInr: cover.siLeftInr, ...(cover.cbOnClaim ? { cbOnClaim: cover.cbOnClaim } : {}),
    // chatAnswersOf now passes the stored govt primary answer on; the stub mirrors that shape.
    ...(cover.primary === true ? { primary: true } : {}),
  }]));
  const answers = {
    covers,
    household: {
      ...(row.household.priority == null ? {} : { priority: row.household.priority }),
      ...(row.household.cashComfortInr == null ? {} : { cashComfortInr: row.household.cashComfortInr }),
      ...(row.household.groupExitWithinMonths == null ? {} : { groupExitWithinMonths: row.household.groupExitWithinMonths }),
    },
    hospitalRef: `name:${row.event.hospital}`, hospitalName: row.event.hospital,
  };
  const real = createClaimRoutePort({
    claimInputs: { async chatAnswersFor() { return answers; } },
    holdingMemberRepository: { async list({ holdingId: id }) { return { truncated: false, members: house.rowsByHolding[id] ?? [] }; } },
    getDeclarations: () => ({ async list() { return { truncated: false, declarations: house.declarations }; } }),
    clock: () => new Date(`${AS_OF}T10:00:00.000Z`),
  });
  const calls = [];
  const loads = [];
  return { calls, loads, port: { async load(input) { calls.push(input); const loaded = await real.load(input); loads.push(loaded); return loaded; } } };
}

const sameRoute = (actual, expected, idOf) => actual === null || expected === null
  ? actual === expected
  : actual.kind === expected.kind && JSON.stringify(actual.coverIds) === JSON.stringify(expected.coverIds.map(idOf));

const resultCache = new Map();
async function measure(sid, variant, tier) {
  const id = `${sid}.${variant}.${tier}`;
  if (resultCache.has(id)) return resultCache.get(id);
  const row = SCENARIOS.find(item => item.id === sid);
  const house = householdOf(row);
  const text = questionOf(row, variant);
  const port = tier === 'A' ? tierAPort(row) : tierBPort(row, house);
  const events = [];
  const chat = createOfflineChat({
    mode: 'ok', taskAware: true, sent: [], exchanges: [], env: ENV, clock: `${AS_OF}T10:00:00.000Z`,
    holdingIds: row.covers.map(cover => holdingId(row, cover)),
    factsByHolding: Object.fromEntries(row.covers.map(cover => [holdingId(row, cover), factsOf(cover)])),
    household: house, claimRouteInputs: port.port, onEvent: event => events.push(event),
  });
  const turn = await chat.ask(text, variant === 'body' ? { procedure: { estimated_cost_inr: row.event.billInr } } : {});
  const routeEvent = events.find(event => event.event === 'chat_claim_route') ?? null;
  // The served answer carries the public intent of the question (claim_process, coverage_question, ...), never 'claim_route': the card is identified by
  // card.ruleResultId (as in chat-claim-route-i503.test.mjs), together with the chat_claim_route event. The intent is recorded per row for the report.
  const noSource = tier === 'B' && UPDATED_ANSWERS[sid]?.noSource === true;
  const reached = routeEvent !== null && turn.answer?.card?.ruleResultId === (noSource ? null : 'claim_route');
  const result = {
    id, scenario: sid, variant, tier, text, reached, error: turn.error ? (turn.error.code ?? 'error') : null, intent: turn.answer?.intent ?? null,
    eventOutcome: routeEvent?.outcome ?? null, eventState: routeEvent?.state ?? null, eventCount: routeEvent?.count ?? null,
    attribution: null, loadedKind: null, missing: null, routeOk: false, reasonsOk: false, engineRoute: null, engineRunnerUp: null, engineReasons: null,
    keyRoute: row.expected.route, keyRunnerUp: row.expected.runnerUp, keyReasons: row.expected.reasons.map(reason => reason.code),
  };
  if (!reached) {
    result.attribution = !isClaimRouteQuestion(text) ? 'matcher' : routeEvent?.outcome === 'load_failed' ? 'load_failed' : routeEvent?.outcome === 'needs_answers' ? 'needs_answers' : port.calls.length === 0 ? 'service_gate' : 'other_not_reached';
  }
  if (tier === 'A') {
    if (reached) {
      result.routeOk = routeEvent.state === row.expected.route.kind;
      // Tier A compares the reason count only: the fake port returns the key's scenario, so the codes are the engine's own. Tier B compares codes.
      result.reasonsOk = routeEvent.count === row.expected.reasons.length;
    }
  } else if (port.loads.length > 0) {
    const loaded = port.loads[port.loads.length - 1];
    result.loadedKind = loaded.kind;
    if (loaded.kind === 'needs_answers') result.missing = loaded.missing.map(item => (item.coverId ? `${item.key}@${item.coverId}` : item.key));
    if (loaded.kind === 'scenario') {
      const engine = routeClaim(loaded.scenario, { asOf: loaded.asOf });
      const idOf = coverId => holdingId(row, row.covers.find(cover => cover.id === coverId));
      result.engineRoute = engine.route; result.engineRunnerUp = engine.runnerUp; result.engineReasons = engine.reasons.map(reason => reason.code);
      result.routeOk = sameRoute(engine.route, row.expected.route, idOf) && sameRoute(engine.runnerUp, row.expected.runnerUp, idOf);
      result.reasonsOk = JSON.stringify(result.engineReasons) === JSON.stringify(result.keyReasons);
    }
  }
  const updated = tier === 'B' ? UPDATED_ANSWERS[sid] : undefined;
  if (updated && port.loads.length > 0) {
    const idOf = coverId => holdingId(row, row.covers.find(cover => cover.id === coverId));
    const said = turn.answer?.answer ?? '';
    const wordsOk = updated.says.every(part => said.includes(part)) && !updated.never.test(said);
    if (updated.needs) {
      const [key, coverId] = updated.needs.split('@');
      result.routeOk = wordsOk && JSON.stringify(result.missing) === JSON.stringify([`${key}@${idOf(coverId)}`]);
      result.reasonsOk = result.routeOk;
    } else {
      const runnerUp = updated.runnerUp === undefined ? row.expected.runnerUp : updated.runnerUp;
      result.routeOk = wordsOk && sameRoute(result.engineRoute, updated.route, idOf) && sameRoute(result.engineRunnerUp, runnerUp, idOf);
      result.reasonsOk = JSON.stringify(result.engineReasons) === JSON.stringify(updated.reasons);
    }
    if (!wordsOk) result.said = said;
  }
  if (reached === false) { result.routeOk = false; result.reasonsOk = false; }
  resultCache.set(id, result);
  return result;
}

const passes = result => result.reached && result.routeOk && result.reasonsOk;

function classOf(result) {
  if (!result.reached) return result.attribution;
  if (!result.routeOk) return result.tier === 'B' && result.loadedKind !== 'scenario' ? `loaded_${result.loadedKind}` : 'route_mismatch';
  return 'reasons_mismatch';
}

for (const row of SCENARIOS) {
  test(`${row.id}: key covers name at least two distinct insurers`, () => {
    assert.ok(new Set(row.covers.map(cover => cover.insurer)).size >= 2);
  });
}

for (const row of SCENARIOS) {
  for (const variant of VARIANTS) {
    for (const tier of TIERS) {
      const id = `${row.id}.${variant}.${tier}`;
      test(`${id}: reaches the claim-route card and routes like the key`, KNOWN_GAPS[id] ? { todo: KNOWN_GAPS[id] } : {}, async () => {
        const result = await measure(row.id, variant, tier);
        assert.equal(result.reached, true, `not reached (${result.attribution}): ${result.text}`);
        assert.equal(result.routeOk, true, `route differs from the key: ${JSON.stringify({ key: result.keyRoute, runnerUp: result.keyRunnerUp, engine: result.engineRoute, event: result.eventState, loaded: result.loadedKind, missing: result.missing, said: result.said })}`);
        assert.equal(result.reasonsOk, true, `reasons differ from the key: ${JSON.stringify({ key: result.keyReasons, engine: result.engineReasons, eventCount: result.eventCount })}`);
      });
    }
  }
}

test('score: per tier and phrasing, reached / route / reasons of 12, and the tier floor', async () => {
  const all = [];
  for (const row of SCENARIOS) for (const variant of VARIANTS) for (const tier of TIERS) all.push(await measure(row.id, variant, tier));
  const lines = [];
  const total = { A: 0, B: 0 };
  for (const tier of TIERS) {
    for (const variant of VARIANTS) {
      const rows = all.filter(result => result.tier === tier && result.variant === variant);
      lines.push(`tier ${tier} ${variant.padEnd(5)} reached ${rows.filter(r => r.reached).length}/12  route ${rows.filter(r => r.reached && r.routeOk).length}/12  reasons ${rows.filter(r => r.reached && r.reasonsOk).length}/12`);
    }
    total[tier] = all.filter(result => result.tier === tier && passes(result)).length;
    lines.push(`tier ${tier} total passing ${total[tier]}/60`);
  }
  console.log(lines.join('\n'));
  if (process.env.G1_WRITE_BASE) writeFileSync(`${process.env.G1_WRITE_BASE}/g1-base.json`, `${JSON.stringify(all.map(result => ({ ...result, failureClass: passes(result) ? null : classOf(result) })), null, 1)}\n`);
  for (const tier of TIERS) assert.ok(total[tier] >= BASE_FLOOR[tier], `tier ${tier} passes ${total[tier]} rows, below the measured base ${BASE_FLOOR[tier]}`);
});

// G2 must keep: look-alike questions that use a treatment word the route adapter knows must still get today's answer, never the card. The matcher
// stays closed: sharing the adapter's treatment list lets routable asks in, but every other word of the question must still be accounted for.
const ENV_ROUTE_OFF = Object.freeze({ ...PROD_FLAGS, CHAT_CLAIM_ROUTE_ENABLED: 'false' });
const MUST_KEEP = [
  'Which policy covers knee replacement?',
  'Is cosmetic surgery covered?',
  'Should I claim from group or retail for skin treatment lekin should papa take insulin',
  'Will my knee replacement claim be approved?',
  'Which policy should I claim from for skin treatment? Also what is my Aadhaar number?',
  'Which plan should I buy for cosmetic treatment?',
];
// #769 review R1: the matcher accepts these (every treatment word is a routable word) but the service guard (routeSmuggled) must still keep today's answer
// because a second clause decides the treatment. No matcher assertion here: the guard, not the matcher, is what holds them.
const MUST_KEEP_GUARDED = [
  'Should I do knee replacement surgery or hip replacement, which policy should I claim from?',
  // #769 review R1: a treatment decision beside any treatment word the matcher accepts keeps today's answer.
  'Which policy should I claim from for stroke and should I keep the stent?',
  'Should papa keep the stent, which cover should I claim from?',
  'Should I do stent and which policy should I claim from?',
  'Should mum go for hip replacement and which policy should I claim from?',
  'Should I do knee replacement or hip replacement, which policy should I claim from?',
  'Should my wife do the caesarean or delivery, which policy should I claim from?',
  'Which policy should I claim from for caesarean and should my wife do it?',
  'Should we do the knee replacement first, which policy should I use?',
  'Stent or bypass, which policy should I claim from?',
];
const shapeOf = ({ answer, error }) => ({ error, status: answer?.status, intent: answer?.intent, text: answer?.answer, source: answer?.answer_source, card: answer?.card, sources: answer?.sources });
for (const question of MUST_KEEP) {
  test(`must keep: "${question}" gets today's answer and never calls the claim-route port`, async () => {
    const calls = [];
    const throwingPort = { async load() { calls.push(1); throw new Error('claim route port must not be called'); } };
    const expected = shapeOf(await createOfflineChat({ mode: 'ok', taskAware: true, sent: [], exchanges: [], onEvent: () => {}, env: ENV_ROUTE_OFF }).ask(question));
    const actual = shapeOf(await createOfflineChat({ mode: 'ok', taskAware: true, sent: [], exchanges: [], onEvent: () => {}, env: ENV, claimRouteInputs: throwingPort }).ask(question));
    assert.deepEqual(actual, expected);
    assert.equal(calls.length, 0);
    assert.equal(isClaimRouteQuestion(question), false);
  });
}
for (const question of MUST_KEEP_GUARDED) {
  test(`must keep (service guard): "${question}" gets today's answer and never calls the claim-route port`, async () => {
    const calls = [];
    const throwingPort = { async load() { calls.push(1); throw new Error('claim route port must not be called'); } };
    const expected = shapeOf(await createOfflineChat({ mode: 'ok', taskAware: true, sent: [], exchanges: [], onEvent: () => {}, env: ENV_ROUTE_OFF }).ask(question));
    const actual = shapeOf(await createOfflineChat({ mode: 'ok', taskAware: true, sent: [], exchanges: [], onEvent: () => {}, env: ENV, claimRouteInputs: throwingPort }).ask(question));
    assert.deepEqual(actual, expected);
    assert.equal(calls.length, 0);
  });
}
