// Pure tests for the digest line against fact matcher of the Household Cover Memory (memory sync spec D1-D4, step B1).
// Synthetic values only; no database, no network. Equality runs on the canonical-number engine of the chat answer guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DIGEST_TOPIC_FACT_KEY, DIGEST_QUALIFIER, factCanonical, matchDigestToFact } from '../src/features/household-memory/digest-match.js';
import { DIGEST_SECTIONS } from '../src/features/policy-digest/index.js';
import { getPolicyFactKey } from '../src/contracts/policy-facts.js';

const fact = (key, valueType, value, over = {}) => ({ id: `f-${key}`, key, valueType, value, status: 'extracted_unverified', sourceTier: 'own_pdf', page: 1, source: 'own_pdf', ...over });
const digest = (topic, quote, over = {}) => ({ id: `d-${topic}`, section: 'x', topic, source: 'insurer_wording', quote, text: quote, page: 2, status: 'extracted_unverified', ...over });

test('(a) copay 10% in the fact and in the quote: agree, with the matched fact', () => {
  const facts = [fact('copay_percent', 'percent', { bp: 1000 })];
  const result = matchDigestToFact({ digest: digest('copay', 'A co-payment of 10% applies to every claim.'), facts });
  assert.equal(result.verdict, 'agree');
  assert.equal(result.fact, facts[0]);
});

test('(b) ped waiting 1095 days against 48 months: clash, with the matched fact', () => {
  const facts = [fact('waiting_ped', 'duration', { days: 1095 })];
  const result = matchDigestToFact({ digest: digest('ped_waiting', 'Pre-existing diseases are covered after 48 months of continuous coverage.'), facts });
  assert.equal(result.verdict, 'clash');
  assert.equal(result.fact, facts[0]);
});

test('(c) a qualifier word keeps an agreeing line on the page: none', () => {
  const facts = [fact('waiting_initial', 'duration', { days: 30 })];
  assert.equal(matchDigestToFact({ digest: digest('initial_waiting', 'A waiting period of 30 days, except accidents.'), facts }).verdict, 'none');
  // The qualifier may sit in the statement text instead of the quote.
  assert.equal(matchDigestToFact({ digest: digest('initial_waiting', 'A waiting period of 30 days applies.', { text: 'Subject to the schedule, 30 days apply.' }), facts }).verdict, 'none');
  // Without the qualifier the same numbers agree.
  assert.equal(matchDigestToFact({ digest: digest('initial_waiting', 'A waiting period of 30 days applies.'), facts }).verdict, 'agree');
});

test('(d) a personal value never clashes: sum insured against a list of plan options is none', () => {
  const facts = [fact('sum_insured', 'money', { amountMinor: 50_000_000 })];
  const result = matchDigestToFact({ digest: digest('sum_insured', 'This plan has sum insured options of INR 3,00,000 or INR 10,00,000.'), facts });
  assert.equal(result.verdict, 'none');
});

test('(e) sum insured 5,00,000 against "Rs 5,00,000": agree', () => {
  const facts = [fact('sum_insured', 'money', { amountMinor: 50_000_000 })];
  assert.equal(matchDigestToFact({ digest: digest('sum_insured', 'Sum insured: Rs 5,00,000'), facts }).verdict, 'agree');
});

test('(f) a topic outside the map is none', () => {
  const facts = [fact('sum_insured', 'money', { amountMinor: 50_000_000 })];
  assert.equal(matchDigestToFact({ digest: digest('definition', 'Hospital means an institution with 15 beds and a fee of Rs 5,00,000.'), facts }).verdict, 'none');
  assert.equal(matchDigestToFact({ digest: digest('plan_option', 'Rs 5,00,000'), facts }).verdict, 'none');
  assert.equal(matchDigestToFact({ digest: { quote: 'Rs 5,00,000', text: 'Rs 5,00,000' }, facts }).verdict, 'none');
});

test('(g) a conflicting or unknown fact is never matched: none', () => {
  const quote = 'A co-payment of 10% applies to every claim.';
  const conflicting = [fact('copay_percent', 'percent', { bp: 1000 }, { status: 'conflicting' })];
  const unknown = [fact('copay_percent', 'percent', { bp: 1000 }, { status: 'unknown' })];
  assert.equal(matchDigestToFact({ digest: digest('copay', quote), facts: conflicting }).verdict, 'none');
  assert.equal(matchDigestToFact({ digest: digest('copay', quote), facts: unknown }).verdict, 'none');
  assert.equal(matchDigestToFact({ digest: digest('copay', quote), facts: [] }).verdict, 'none');
  // The first usable fact of the key is the one compared.
  const second = fact('copay_percent', 'percent', { bp: 1000 }, { id: 'second' });
  const result = matchDigestToFact({ digest: digest('copay', quote), facts: [...unknown, ...conflicting, second] });
  assert.equal(result.verdict, 'agree');
  assert.equal(result.fact, second);
});

test('(h) every mapped topic is a digest topic and every mapped value is a registry fact key', () => {
  const topics = new Set(DIGEST_SECTIONS.flatMap(section => section.topics));
  assert.ok(Object.isFrozen(DIGEST_TOPIC_FACT_KEY));
  assert.equal(Object.keys(DIGEST_TOPIC_FACT_KEY).length, 16);
  for (const [topic, key] of Object.entries(DIGEST_TOPIC_FACT_KEY)) {
    assert.ok(topics.has(topic), `topic ${topic} is in DIGEST_SECTIONS`);
    assert.ok(getPolicyFactKey(key), `fact key ${key} is in the registry`);
  }
});

test('(h) the map is exactly the pinned one', () => {
  assert.deepEqual({ ...DIGEST_TOPIC_FACT_KEY }, {
    sum_insured: 'sum_insured', room_rent_limit: 'room_rent_limit', icu_limit: 'icu_limit', copay: 'copay_percent', zone_copay: 'copay_zone_percent', deductible: 'deductible',
    initial_waiting: 'waiting_initial', ped_waiting: 'waiting_ped', maternity_waiting: 'waiting_maternity', pre_hosp: 'pre_hospitalisation_days', post_hosp: 'post_hospitalisation_days',
    grace_period: 'grace_period', free_look: 'free_look_period', intimation_timeline: 'claim_intimation_window', document_timeline: 'claim_submission_deadline', ambulance: 'ambulance_limit',
  });
});

test('(i) several numbers in one quote: any grounded number agrees (36 months equals 1095 days)', () => {
  const facts = [fact('waiting_ped', 'duration', { days: 1095 })];
  const result = matchDigestToFact({ digest: digest('ped_waiting', '30 days initial, 36 months for pre-existing'), facts });
  assert.equal(result.verdict, 'agree');
  assert.equal(result.fact, facts[0]);
});

test('no number in the quote, or a number of another family: none', () => {
  const facts = [fact('waiting_ped', 'duration', { days: 1095 })];
  assert.equal(matchDigestToFact({ digest: digest('ped_waiting', 'Pre-existing diseases are covered after the waiting period.'), facts }).verdict, 'none');
  assert.equal(matchDigestToFact({ digest: digest('ped_waiting', 'Pre-existing diseases carry a co-payment of 20%.'), facts }).verdict, 'none');
});

test('a product-term clash is still a clash with a qualifier word (the qualifier only hides an agreement)', () => {
  const facts = [fact('waiting_ped', 'duration', { days: 1095 })];
  assert.equal(matchDigestToFact({ digest: digest('ped_waiting', 'After 48 months, except accidents.'), facts }).verdict, 'clash');
});

test('a quote that is not a string falls back to the statement text', () => {
  const facts = [fact('copay_percent', 'percent', { bp: 1000 })];
  assert.equal(matchDigestToFact({ digest: { topic: 'copay', quote: null, text: 'The co-payment is 10% of each claim.' }, facts }).verdict, 'agree');
  assert.equal(matchDigestToFact({ digest: { topic: 'copay', text: 'The co-payment is 20% of each claim.' }, facts }).verdict, 'clash');
});

test('factCanonical: money in paise, percent in basis points, duration in days and months, any other type empty', () => {
  assert.deepEqual(factCanonical(fact('sum_insured', 'money', { amountMinor: 50_000_000 })), [{ kind: 'money', value: 50_000_000 }]);
  assert.deepEqual(factCanonical(fact('copay_percent', 'percent', { bp: 1000 })), [{ kind: 'percent_bps', value: 1000 }]);
  const duration = factCanonical(fact('waiting_ped', 'duration', { days: 1095 }));
  assert.ok(duration.some(item => item.kind === 'duration_days' && item.value === 1095));
  assert.ok(duration.some(item => item.kind === 'duration_months' && item.value === 36));
  assert.deepEqual(factCanonical(fact('network_type', 'enum', { value: 'wide' })), []);
  assert.deepEqual(factCanonical(fact('tpa_name', 'text', { text: 'Zephyr TPA' })), []);
  assert.deepEqual(factCanonical(fact('renewal_date', 'date', { iso: '2027-01-10' })), []);
});

test('DIGEST_QUALIFIER names the qualifier words and not plain wording', () => {
  for (const word of ['except', 'unless', 'other than', 'provided that', 'subject to', 'excluding', 'only if', 'but not']) assert.match(`This holds ${word} stated.`, DIGEST_QUALIFIER, word);
  assert.doesNotMatch('Accident cover applies for 30 days.', DIGEST_QUALIFIER);
});
