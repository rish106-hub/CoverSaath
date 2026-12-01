// Golden and failure-path tests for the pure Household Cover Memory composer (ADR 0041). Synthetic data only; no database, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compose, maskPolicyNumber } from '../src/features/household-memory/index.js';
import { HOUSEHOLD_MEMORY_SECTIONS, LINE_FACT_CLASSES, LINE_STATUSES } from '../src/contracts/household-memory.js';
import { maskPolicyNumber as maskFromService } from '../src/backend/services/memory-document.js';

const clock = () => new Date('2026-11-26T10:00:00Z');
const money = amountMinor => ({ amountMinor });

const members = [
  { id: 'm1', relationship: 'self', memberKind: 'policyholder', dobIso: '1988-03-14', ageBand: '36-45' },
  { id: 'm2', relationship: 'spouse', memberKind: 'dependent', dobIso: null, ageBand: '36-45' },
  { id: 'm3', relationship: 'father', memberKind: 'dependent', dobIso: null, ageBand: '66-75' },
  { id: 'm4', relationship: 'mother', memberKind: 'dependent', dobIso: null, ageBand: '66-75' },
];

const holdingA = {
  id: 'h1', createdAt: '2026-01-01T00:00:00Z', insurerName: 'Sample Insurer One', productName: 'Family Floater Plan', uin: 'SAMPLE001V01',
  policyNumber: 'SYNTH-0000-5678-9012', periodStartIso: '2025-12-01', periodEndIso: '2026-11-30', status: 'ready', insurerId: 'ins-one', unreadable: false,
  facts: [
    { id: 'f1', key: 'sum_insured', valueType: 'money', value: money(50000000), status: 'extracted_unverified', sourceTier: 'own_pdf', page: 1, source: 'own_pdf' },
    { id: 'f2', key: 'premium_total', valueType: 'money', value: money(2400000), status: 'extracted_unverified', sourceTier: 'own_pdf', page: 1, source: 'own_pdf' },
    { id: 'f3', key: 'waiting_ped', valueType: 'duration', value: { days: 1095 }, status: 'extracted_unverified', sourceTier: 'own_pdf', page: 3, source: 'own_pdf' },
    { id: 'f4', key: 'copay_percent', valueType: 'percent', value: { bp: 1000 }, status: 'reviewed_reference', sourceTier: 'ida_wording', page: 7, source: 'insurer' },
    { id: 'f5', key: 'network_type', valueType: 'enum', value: { value: 'wide' }, status: 'extracted_unverified', sourceTier: 'ida_wording', page: 9, source: 'insurer' },
    { id: 'f9', key: 'tpa_name', valueType: 'text', value: { text: 'Sample TPA' }, status: 'extracted_unverified', sourceTier: 'own_pdf', page: 2, source: 'own_pdf' },
    { id: 'f6', key: 'deductible', valueType: 'money', value: money(0), status: 'unknown', sourceTier: 'own_pdf', page: null, source: 'own_pdf' },
  ],
  conflicts: [{ id: 'c1', key: 'sum_insured', reason: 'own_vs_declaration', memberId: 'm1' }],
  digestLines: [
    { id: 'd1', section: 'room_icu', text: 'Room rent is capped at one percent of the sum insured per day.', page: 12, status: 'extracted_unverified' },
    { id: 'd2', section: 'exclusions', text: 'Cosmetic procedures are not covered.', page: 14, status: 'extracted_unverified' },
    { id: 'd3', section: 'claims', text: 'Cashless claims need prior authorisation for planned stays.', page: 20, status: 'extracted_unverified' },
  ],
  members: [
    { memberId: 'm1', relationship: 'self', memberKind: 'policyholder', statedAge: 38, dobIso: '1988-03-14', ageBand: '36-45' },
    { memberId: 'm2', relationship: 'spouse', memberKind: 'dependent', statedAge: null, dobIso: null, ageBand: '36-45' },
  ],
  declarations: [{ id: 'dc1', memberId: 'm1', condition: 'diabetes' }],
  payments: [{ id: 'p1', amountMinor: 2400000, paidIso: '2025-11-20' }],
  dues: [{ id: 'u1', amountMinor: 2500000, dueIso: '2026-12-01', status: 'open' }],
  hospitals: { cashlessCount: 4200, nearby: [{ name: 'Sample Hospital', city: 'Pune', cashless: true }] },
  sources: [{ kind: 'policy_schedule', pages: [1, 2] }], digestBuiltAt: '2026-11-20T00:00:00Z', fssVersionId: 'fss-v1',
};

const holdingB = {
  id: 'h2', createdAt: '2026-02-01T00:00:00Z', insurerName: 'Sample Insurer Two', productName: 'Senior Plan', uin: 'SAMPLE002V01',
  policyNumber: 'SENIOR-4455', periodStartIso: '2026-01-10', periodEndIso: '2027-01-09', status: 'ready', insurerId: 'ins-two', unreadable: false,
  facts: [
    { id: 'f7', key: 'sum_insured', valueType: 'money', value: money(30000000), status: 'extracted_unverified', sourceTier: 'own_pdf', page: 1, source: 'own_pdf' },
    { id: 'f8', key: 'renewal_date', valueType: 'date', value: { iso: '2027-01-10' }, status: 'extracted_unverified', sourceTier: 'own_pdf', page: 1, source: 'own_pdf' },
  ],
  conflicts: [], digestLines: [
    { id: 'd4', section: 'other_benefits', text: 'Annual health check-up is included once a year.', page: 5, status: 'extracted_unverified' },
  ],
  members: [
    { memberId: 'm3', relationship: 'father', memberKind: 'dependent', statedAge: 70, dobIso: null, ageBand: '66-75' },
    { memberId: 'm4', relationship: 'mother', memberKind: 'dependent', statedAge: null, dobIso: null, ageBand: '66-75' },
  ],
  declarations: [], payments: [], dues: [], hospitals: { cashlessCount: 3000, nearby: [] }, sources: [], digestBuiltAt: null, fssVersionId: null,
};

const contacts = { 'ins-one': [{ id: 'k1', kind: 'phone', value: '1800-000-0001', purpose: 'claims', documents: 3 }] };
const build = (overrides = {}) => compose({ householdId: 'hh1', holdings: [holdingB, holdingA], members, contacts, healthConditions: [], clock, ...overrides });

test('golden: 14 sections in contract order, policies tagged by createdAt', () => {
  const memory = build();
  assert.deepEqual(memory.sections.map(section => section.key), HOUSEHOLD_MEMORY_SECTIONS.map(section => section.key));
  assert.equal(memory.sections.length, 14);
  assert.match(memory.markdown, /\[Policy A\] Insurer: Sample Insurer One/);
  assert.match(memory.markdown, /\[Policy B\] Insurer: Sample Insurer Two/);
  const headings = [...memory.markdown.matchAll(/^## (.+)$/gm)].map(match => match[1]);
  assert.deepEqual(headings, HOUSEHOLD_MEMORY_SECTIONS.map(section => section.title));
});

test('every line object carries id, policy, source, page, status and factClass from the closed vocabularies', () => {
  const memory = build();
  assert.ok(memory.lines.length > 20);
  for (const line of memory.lines) {
    assert.deepEqual(Object.keys(line).sort(), ['factClass', 'id', 'page', 'policy', 'source', 'status']);
    assert.ok(LINE_FACT_CLASSES.includes(line.factClass), line.id);
    assert.ok(LINE_STATUSES.includes(line.status), line.id);
    assert.ok(line.policy && line.source && line.id);
  }
  const ids = memory.lines.map(line => line.id);
  for (const expected of ['fact:f1', 'digest:d1', 'decl:dc1', 'pay:p1', 'due:u1', 'member:m1', 'contact:k1', 'hosp:ins-one']) assert.ok(ids.includes(expected), expected);
});

test('line format and fact classes: personal values and premiums never product_term', () => {
  const memory = build();
  assert.match(memory.markdown, /^- \[Policy A\] Sum insured: INR 5,00,000 \(read from your policy schedule, not yet confirmed by you\) \[own_pdf, p\.1\] \^fact:f1$/m);
  const classOf = id => memory.lines.find(line => line.id === id).factClass;
  assert.equal(classOf('fact:f1'), 'personal_value');
  assert.equal(classOf('fact:f2'), 'premium');
  assert.equal(classOf('fact:f3'), 'product_term');
  assert.equal(classOf('digest:d1'), 'product_term');
  assert.equal(classOf('decl:dc1'), 'declaration');
  assert.equal(classOf('contact:k1'), 'contact');
  assert.equal(classOf('hosp:ins-one'), 'location');
});

test('digest lines land in the mapped sections; lexicon match reaches OPD', () => {
  const memory = build();
  const sectionOf = id => memory.sections.find(section => section.lines.some(line => line.id === id))?.key;
  assert.equal(sectionOf('digest:d1'), 'cover_limits');
  assert.equal(sectionOf('digest:d2'), 'exclusions_terms');
  assert.equal(sectionOf('digest:d3'), 'claims_network');
  assert.equal(sectionOf('digest:d4'), 'opd_wellness');
  const opd = memory.sections.find(section => section.key === 'opd_wellness');
  assert.doesNotMatch(opd.markdown, /Not stated in your documents or the insurer's wording/);
});

test('fallback: empty OPD reads the exact unknown sentence', () => {
  const memory = build({ holdings: [{ ...holdingA, digestLines: [] }] });
  assert.match(memory.markdown, /Not stated in your documents or the insurer's wording\. \[unknown\]/);
});

test('fallback: missing TPA reads "Not stated in your documents"', () => {
  const memory = build();
  assert.match(memory.markdown, /\[Policy B\] TPA: Not stated in your documents/);
  assert.match(memory.markdown, /\[Policy A\] TPA: Sample TPA \(read from your policy schedule, not yet confirmed by you\) \[own_pdf, p\.2\] \^fact:f9/);
  assert.equal(memory.lines.find(line => line.id === 'fact:f9').status, 'extracted_unverified');
  assert.equal(memory.lines.filter(line => line.id === 'fact:f9').length, 1);
  assert.doesNotMatch(memory.markdown, /TPA: Sample TPA \(confirmed by you\)/);
  assert.match(memory.markdown, /\[Policy A\] TPA: Sample TPA\n/);
});

const periodFacts = [
  { id: 'p1', key: 'start_date', valueType: 'date', value: { iso: '2025-12-01' }, status: 'extracted_unverified', sourceTier: 'own_pdf', page: 1, source: 'own_pdf' },
  { id: 'p2', key: 'end_date', valueType: 'date', value: { iso: '2026-11-30' }, status: 'conflicting', sourceTier: 'own_pdf', page: 1, source: 'own_pdf' },
];

test('period: identity line has no Period; period lines carry the fact status; derived renewal keeps the end fact source and status', () => {
  const memory = build({ holdings: [{ ...holdingA, facts: [...holdingA.facts, ...periodFacts] }] });
  assert.doesNotMatch(memory.markdown, /Period:/);
  assert.match(memory.markdown, /Start date: 2025-12-01 \(read from your policy schedule, not yet confirmed by you\) \[own_pdf, p\.1\] \^fact:p1/);
  assert.equal(memory.lines.find(line => line.id === 'fact:p2').status, 'conflicting');
  const renewal = memory.lines.find(line => line.id === 'holding:h1.renewal');
  assert.equal(renewal.status, 'conflicting');
  assert.equal(renewal.source, 'own_pdf');
  assert.equal(renewal.page, 1);
  const noFact = build({ holdings: [holdingA] }).lines.find(line => line.id === 'holding:h1.renewal');
  assert.notEqual(noFact.source, 'owner statement');
  assert.equal(noFact.status, 'extracted_unverified');
});

test('declarations: a nominee is not a condition, a label with a phone number is hidden, conditions keep their wording', () => {
  const declarations = [
    { id: 'n1', memberId: 'm1', kind: 'nominee', label: 'Sample Nominee', condition: 'sample_nominee' },
    { id: 'n2', memberId: 'm1', kind: 'nominee', label: 'Sample Nominee 98765 43210', condition: 'x' },
    { id: 'c9', memberId: 'm1', kind: 'pre_existing_disease', label: 'Diabetes type 2', condition: 'diabetes_type_2' },
    { id: 'c8', memberId: 'm1', kind: 'prior_condition', label: 'Call 98765 43210', condition: 'x' },
  ];
  const { markdown } = build({ holdings: [{ ...holdingA, declarations }] });
  assert.match(markdown, /Declared nominee: Sample Nominee \(self\).*\^decl:n1/);
  assert.doesNotMatch(markdown, /Declared condition: Sample Nominee/);
  assert.match(markdown, /Declared nominee: details hidden.*\^decl:n2/);
  assert.match(markdown, /Declared condition: Diabetes type 2 .*\^decl:c9/);
  assert.match(markdown, /Declared condition: details hidden.*\^decl:c8/);
  assert.equal(markdown.includes('98765'), false);
});

test('conditionCheck false: no undeclared-condition finding', () => {
  const healthConditions = [{ memberId: 'm1', condition: 'asthma' }];
  assert.match(build({ healthConditions }).markdown, /is in your health notes but not in/);
  assert.doesNotMatch(build({ healthConditions, conditionCheck: false }).markdown, /is in your health notes but not in/);
});

test('fallback: no valid contact reads the schedule helpline sentence; invalid contacts are never shown', () => {
  const memory = build({ contacts: { 'ins-one': [{ id: 'bad', kind: 'phone', value: '98765 43210', purpose: 'claims', documents: 1 }] } });
  assert.match(memory.markdown, /Use the helpline printed on your policy schedule \[unknown\]/);
  assert.doesNotMatch(memory.markdown, /98765/);
  assert.ok(!memory.lines.some(line => line.id.startsWith('contact:')));
});

test('policy number is masked through maskPolicyNumber and never printed in full', () => {
  const memory = build();
  assert.match(memory.markdown, /Policy number: XXXXXXXXXXXX9012/);
  assert.doesNotMatch(memory.markdown, /SYNTH-0000-5678-9012/);
  assert.equal(maskPolicyNumber('SYNTH-0000-5678-9012'), 'XXXXXXXXXXXX9012');
  assert.equal(maskPolicyNumber('123'), null);
  assert.equal(maskFromService, maskPolicyNumber);
});

test('no 10+ digit run in the markdown except the validated toll-free number; dob is never printed', () => {
  const dirty = { ...holdingA, digestLines: [...holdingA.digestLines, { id: 'd9', section: 'plan', text: 'Call 9876543210 or mail help@example.invalid', page: 2, status: 'extracted_unverified' }] };
  const memory = build({ holdings: [dirty, holdingB] });
  const runs = memory.markdown.replace(/1800-000-0001/g, '').match(/\d{10,}/g);
  assert.equal(runs, null);
  assert.ok(!memory.lines.some(line => line.id === 'digest:d9'), 'a digest line with contact values is dropped');
  assert.doesNotMatch(memory.markdown, /1988-03-14/);
  assert.match(memory.markdown, /Toll-free|helpline: 1800-000-0001/);
});

test('age: statedAge, then age from date of birth at clock(), then age band', () => {
  const memory = build();
  const peopleA = memory.markdown;
  assert.match(peopleA, /Self, age 38 .*\^member:m1/);
  assert.match(peopleA, /Spouse \(dependent\), age band 36-45/);
  const fromDob = build({ holdings: [{ ...holdingA, members: [{ memberId: 'm1', relationship: 'self', memberKind: 'policyholder', statedAge: null, dobIso: '1988-03-14', ageBand: null }] }] });
  assert.match(fromDob.markdown, /Self, age 38 /);
});

test('renewal precedence: fact, then period end plus one day, then earliest open due', () => {
  const memory = build();
  assert.match(memory.markdown, /\[Policy B\] Renewal date: 2027-01-10/);
  assert.match(memory.markdown, /\[Policy A\] Renewal date: 2026-12-01/);
  const noPeriod = build({ holdings: [{ ...holdingA, periodEndIso: null }] });
  assert.match(noPeriod.markdown, /Renewal date: 2026-12-01 .*\^due:u1/);
  const factWins = build({ holdings: [{ ...holdingA, facts: [...holdingA.facts, { id: 'f9', key: 'renewal_date', valueType: 'date', value: { iso: '2026-12-15' }, status: 'extracted_unverified', sourceTier: 'own_pdf', page: 2, source: 'own_pdf' }] }] });
  assert.match(factWins.markdown, /Renewal date: 2026-12-15/);
});

test('unreadable holding shows one consent line and nothing else', () => {
  const memory = build({ holdings: [holdingA, { ...holdingB, unreadable: true }] });
  assert.match(memory.markdown, /\[Policy B\] Not shown: consent withdrawn/);
  assert.doesNotMatch(memory.markdown, /Sample Insurer Two/);
  assert.ok(!memory.lines.some(line => line.id === 'fact:f7' || line.id === 'digest:d4'));
});

test('hospitals: count and at most 5 names, no pincode; pointer carries the holding id', () => {
  const many = { ...holdingA, hospitals: { cashlessCount: 9, nearby: Array.from({ length: 8 }, (_, index) => ({ name: `Sample Hospital ${index}`, city: 'Pune', cashless: true })) } };
  const memory = build({ holdings: [many] });
  assert.match(memory.markdown, /Cashless network hospitals: 9/);
  assert.equal((memory.markdown.match(/Sample Hospital \d/g) ?? []).length, 5);
  assert.match(memory.markdown, /GET \/api\/v1\/holdings\/h1\/hospitals\?pincode=/);
});

test('differences table is side by side and never ranks', () => {
  const differences = build().sections.find(section => section.key === 'differences').markdown;
  assert.match(differences, /\| Item \| Policy A \| Policy B \|/);
  assert.match(differences, /\| Sum insured \| INR 5,00,000 \| INR 3,00,000 \|/);
  assert.doesNotMatch(build().markdown, /\bbetter\b|\bbest\b/i);
});

test('compose is pure: same input gives the same output and input is not mutated', () => {
  const before = JSON.stringify([holdingA, holdingB]);
  assert.equal(build().markdown, build().markdown);
  assert.equal(JSON.stringify([holdingA, holdingB]), before);
});

// ---- Memory sync (spec G1, G2, D1-D4; step B1): digest lines are checked against fact lines, clashes are cited, labels follow the source. ----
// The new composer exports are read with a dynamic import inside the cases, so the cases above keep running while the exports are missing.
const sectionLines = (memory, key) => memory.sections.find(section => section.key === key).lines;
const openIssuesOf = memory => Number(/- Open issues: (\d+)/.exec(memory.markdown)[1]);
// The same copay (10%) the fact says, quoted by the insurer's wording: a digest line that agrees with fact:f4.
const agreeLine = { id: 'dAgree', section: 'copay', topic: 'copay', source: 'insurer_wording', quote: 'A co-payment of 10% applies to every claim.', text: 'A co-payment of 10% applies to every claim.', page: 7, status: 'extracted_unverified' };
// 48 months where fact:f3 says 1095 days (36 months): a product-term clash.
const clashText = 'Pre-existing diseases are covered after 48 months of continuous coverage.';
const clashLine = { id: 'dClash', section: 'waiting', topic: 'ped_waiting', source: 'insurer_wording', quote: clashText, text: clashText, page: 8, status: 'extracted_unverified' };
const ownLine = { id: 'dOwn', section: 'exclusions', topic: 'specific_exclusion', source: 'own_pdf', quote: 'Dental treatment is not covered.', text: 'Dental treatment is not covered.', page: 9, status: 'extracted_unverified' };
const withDigest = (...extra) => ({ ...holdingA, digestLines: [...holdingA.digestLines, ...extra] });

test('sync: a digest line that agrees with a fact line is hidden, the fact line stands once', () => {
  const memory = build({ holdings: [withDigest(agreeLine), holdingB] });
  assert.ok(!memory.lines.some(line => line.id === 'digest:dAgree'), 'the agreeing digest line is not a cited line');
  assert.doesNotMatch(memory.markdown, /A co-payment of 10% applies to every claim/);
  assert.doesNotMatch(memory.markdown, /\^digest:dAgree/);
  assert.equal(memory.lines.filter(line => line.id === 'fact:f4').length, 1);
  assert.equal((memory.markdown.match(/Copay percent: 10%/g) ?? []).length, 1, 'one copay line, not two');
  // A line without a topic or with an unmapped topic is never hidden: the existing digest lines stay.
  for (const id of ['digest:d1', 'digest:d2', 'digest:d3']) assert.ok(memory.lines.some(line => line.id === id), id);
});

test('sync: an agreeing line with a qualifier word stays on the page', () => {
  const qualified = { ...agreeLine, id: 'dQual', quote: 'A co-payment of 10% applies, except for accidents.', text: 'A co-payment of 10% applies, except for accidents.' };
  const memory = build({ holdings: [withDigest(qualified), holdingB] });
  assert.ok(memory.lines.some(line => line.id === 'digest:dQual'));
});

test('sync: a clash is one cited digest line in open questions, conflicting, with the exact sentence, and not in waiting periods', () => {
  const base = build({ holdings: [holdingA, holdingB] });
  const memory = build({ holdings: [withDigest(clashLine), holdingB] });
  const open = sectionLines(memory, 'open_questions').find(line => line.id === 'digest:dClash');
  assert.ok(open, 'cited digest:dClash in open_questions');
  assert.equal(open.status, 'conflicting');
  assert.equal(open.factClass, 'product_term');
  assert.equal(open.source, 'insurer_wording');
  assert.equal(open.policy, 'Policy A');
  assert.ok(!sectionLines(memory, 'waiting_periods').some(line => line.id === 'digest:dClash'), 'absent from waiting_periods');
  assert.equal(memory.lines.filter(line => line.id === 'digest:dClash').length, 1);
  const expected = `Waiting ped: your policy document says 1095 days; the insurer's wording says "${clashText.replace(/\.$/, '')}". Choose the right one.`;
  const openMarkdown = memory.sections.find(section => section.key === 'open_questions').markdown;
  assert.ok(openMarkdown.includes(`- [Policy A] ${expected} [insurer_wording, p.8] ^digest:dClash`), openMarkdown);
  assert.equal(openIssuesOf(memory), openIssuesOf(base) + 1, 'Open issues goes up by one');
});

test('sync: agreeing lines do not change Open issues; two clashes add two', () => {
  const base = build({ holdings: [holdingA, holdingB] });
  assert.equal(openIssuesOf(build({ holdings: [withDigest(agreeLine), holdingB] })), openIssuesOf(base));
  const second = { ...clashLine, id: 'dClash2', topic: 'copay', section: 'copay', quote: 'A co-payment of 20% applies to every claim.', text: 'A co-payment of 20% applies to every claim.' };
  assert.equal(openIssuesOf(build({ holdings: [withDigest(clashLine, second), holdingB] })), openIssuesOf(base) + 2);
});

test('sync: a clash against the owner own page reads "another page of your policy document"', () => {
  const memory = build({ holdings: [withDigest({ ...clashLine, id: 'dClashOwn', source: 'own_pdf' }), holdingB] });
  const line = sectionLines(memory, 'open_questions').find(item => item.id === 'digest:dClashOwn');
  assert.ok(line);
  assert.equal(line.source, 'own_pdf');
  assert.equal(line.status, 'conflicting');
  assert.match(memory.markdown, /Waiting ped: your policy document says 1095 days; another page of your policy document says ".*48 months of continuous coverage"\. Choose the right one\./);
});

test('sync: an own_pdf digest line renders the own_pdf source and label, not the insurer wording', () => {
  const memory = build({ holdings: [withDigest(ownLine), holdingB] });
  const line = memory.lines.find(item => item.id === 'digest:dOwn');
  assert.ok(line);
  assert.equal(line.source, 'own_pdf');
  assert.equal(line.factClass, 'product_term');
  assert.match(memory.markdown, /Dental treatment is not covered\. \(read from your policy schedule, not yet confirmed by you\) \[own_pdf, p\.9\] \^digest:dOwn/);
  assert.ok(sectionLines(memory, 'exclusions_terms').some(item => item.id === 'digest:dOwn'));
});

test('sync: a digest line with no source stays insurer_wording', () => {
  const memory = build({ holdings: [holdingA, holdingB] });
  assert.equal(memory.lines.find(line => line.id === 'digest:d1').source, 'insurer_wording');
  assert.match(memory.markdown, /\[insurer_wording, p\.12\] \^digest:d1/);
  const odd = build({ holdings: [withDigest({ ...ownLine, id: 'dOdd', source: 'something_else' }), holdingB] });
  assert.equal(odd.lines.find(line => line.id === 'digest:dOdd').source, 'insurer_wording');
});

test('sync: the stale_reference state shows the exact reason in sources, with the real version and day', async () => {
  const { DIGEST_STATE_TEXT, CLASH_TAIL } = await import('../src/features/household-memory/compose.js');
  assert.equal(CLASH_TAIL, 'Choose the right one.');
  assert.deepEqual({ ...DIGEST_STATE_TEXT }, {
    no_reference: "Insurer wording summary: not available, this policy is not linked to the insurer's published wording.",
    not_built: 'Insurer wording summary: not built yet.',
    build_failed: 'Insurer wording summary: the last build did not finish.',
    stale_reference: "Insurer wording summary: hidden, the insurer's published wording has a newer version than the one summarised.",
    document_unreadable: 'Insurer wording summary: hidden, a document it was built from can no longer be read.',
    no_lines: 'Insurer wording summary: built, but no line passed the checks.',
  });
  const memory = build({ holdings: [{ ...holdingA, digestState: 'stale_reference', digestLines: [] }, holdingB] });
  const sources = memory.sections.find(section => section.key === 'sources').markdown;
  assert.ok(sources.includes("[Policy A] Insurer wording summary: hidden, the insurer's published wording has a newer version than the one summarised."), sources);
  assert.match(sources, /\[Policy A\] Documents: .*Insurer reference version: fss-v1\. Digest built: 2026-11-20\./);
  // A policy with no digest state gets no reason line; a served state has none either.
  assert.doesNotMatch(sources, /\[Policy B\] Insurer wording summary/);
  const served = build({ holdings: [{ ...holdingA, digestState: 'served' }, holdingB] }).sections.find(section => section.key === 'sources').markdown;
  assert.doesNotMatch(served, /Insurer wording summary/);
  const notBuilt = build({ holdings: [holdingA, { ...holdingB, digestState: 'not_built' }] }).sections.find(section => section.key === 'sources').markdown;
  assert.ok(notBuilt.includes('[Policy B] Insurer wording summary: not built yet.'), notBuilt);
});

// T2.3: the people line carries relation, name, listed and declared conditions and the page, built by code from holding_members values.
test('people: one line per covered member with relation, name, listed and declared conditions and page; unconfirmed rows are labelled', () => {
  const coveredHolding = {
    ...holdingA,
    members: [
      { memberId: 'm-asha', relationship: 'Spouse', name: 'Asha Verma', memberKind: 'dependent', ageBand: '36-45', listedConditions: null, page: 2, confirmed: true },
      { memberId: 'm-sunita', relationship: 'Mother', name: 'Sunita Verma', memberKind: 'dependent', ageBand: '66-75', listedConditions: ['Diabetes Mellitus'], page: 2, confirmed: true },
      { memberId: 'hmem-1', relationship: 'son', name: 'Kabir Verma', memberKind: 'policyholder', ageBand: null, listedConditions: null, page: 2, confirmed: false },
    ],
    declarations: [
      { id: 'dc-asha', memberId: 'm-asha', kind: 'pre_existing_disease', label: 'Hypertension', condition: 'hypertension' },
      { id: 'dc-nominee', memberId: 'm-asha', kind: 'nominee', label: 'Sample Nominee', condition: 'sample_nominee' },
    ],
  };
  const { sections, markdown } = build({ holdings: [coveredHolding] });
  const people = sections.find(section => section.key === 'people').markdown;
  assert.match(people, /Spouse \(Asha Verma\).*conditions: Hypertension/);
  assert.equal(people.includes('Sample Nominee'), false);
  assert.match(people, /Mother \(Sunita Verma\).*conditions: Diabetes Mellitus, read from page 2/);
  assert.match(people, /Son \(Kabir Verma\).*unconfirmed/);
  assert.equal(people.split('\n').filter(line => /^- /.test(line)).length, 3);
  assert.match(markdown, /People covered: 3/);
});

// RM2.4 T3: a schedule-listed condition the person says does not apply is printed with the dispute note, never as a plain condition.
test('people: a disputed listed condition carries the dispute suffix and never reads as a plain condition; the other labels stay plain', () => {
  const coveredHolding = {
    ...holdingA,
    members: [
      { memberId: 'm-sunita', relationship: 'Mother', name: 'Sunita Verma', memberKind: 'dependent', ageBand: '66-75', listedConditions: ['Diabetes Mellitus', 'Thyroid'], disputedConditions: ['Diabetes Mellitus'], page: 2, confirmed: true },
      { memberId: 'm-asha', relationship: 'Spouse', name: 'Asha Verma', memberKind: 'dependent', ageBand: '36-45', listedConditions: ['Asthma'], page: 2, confirmed: true },
    ],
    declarations: [],
  };
  const people = build({ holdings: [coveredHolding] }).sections.find(section => section.key === 'people').markdown;
  assert.match(people, /Mother \(Sunita Verma\).*conditions: Diabetes Mellitus \(listed in the schedule; you said it does not apply\); Thyroid, read from page 2/);
  assert.equal(/conditions: Diabetes Mellitus[;,]/.test(people), false, 'the disputed label is never plain');
  assert.match(people, /Spouse \(Asha Verma\).*conditions: Asthma, read from page 2/);
  assert.equal(people.includes('Asthma (listed'), false);
});

// T3.6c: an open conflict reads as a question the owner can settle, never as a pointer to the insurer. FOR LEGAL REVIEW: wording.
test('open conflict question ends with "Choose the right one."', () => {
  const memory = build({ holdings: [holdingA] });
  const markdown = memory.sections.find(section => section.key === 'open_questions').markdown;
  assert.match(markdown, /^- \[Policy A\] Two readings of sum insured disagree \(own vs declaration\)\. Choose the right one\.$/m);
  assert.doesNotMatch(JSON.stringify(memory), /check with (the|your) insurer/i);
});
