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
