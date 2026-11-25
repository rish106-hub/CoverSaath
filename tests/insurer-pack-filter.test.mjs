import assert from 'node:assert/strict';
import test from 'node:test';
import { holdsIdentityLabel, insurerPackWindows, insurerWindowBlocked } from '../src/backend/services/policy-evidence-service.js';
import { looksLikeSchedule } from '../src/features/policy-evidence/clauses.js';
import { validateLines } from '../src/features/policy-digest/line-validator.js';

// Synthetic wording in the shape of public insurer rule prose (#242). No real pack text, no household data.
const P39A = 'a. The Policyholder may cancel this Policy by giving 7 days’ written notice and in such an event, the Company shall refund to the Insured a pro-rata premium for the unexpired Policy Period.';
const P39B = 'b. The Company may cancel the Policy at any time on grounds of established fraud by giving 15 days’ written notice. There would be no refund of premium.';
const P40E = 'e. In case of instalment premium due not received within the Grace Period, the Policy will get cancelled';

const W4C_PASS = [
  'The policyholder may cancel this policy by giving 15 days written notice to the Company.',
  'The Policyholder shall be entitled to a refund on a short period scale after cancellation.',
  'The policy holder can port the policy to another insurer at least 45 days before renewal.',
  'Any policyholder who wishes to port must apply to the new insurer before the renewal date.',
  'Each policyholder may renew the policy for life, subject to timely payment.',
  'The policyholder must notify the Company of any change in occupation within 30 days.',
  'The policyholder is required to disclose all material facts at the time of proposal.',
  'The Policyholder may seek a migration to a similar plan of the Company without losing credit.',
  'The policyholder has the right to a free look period of 30 days from receipt of the policy document.',
  'Such policyholder shall not be denied renewal on the ground of having made a claim.',
];
const W4C_DROP = [
  'Policyholder: Example Person Name, residing in the city.',
  'Policyholder Name Example Person on the schedule.',
  'Name of the policyholder: Example Person',
  'The policyholder Ravi Example signed the proposal form here.',
  'The policyholder, Ravi Example, may cancel the policy.',
  'The policy holder - Example Person is the proposer.',
  'The policyholder may call the mobile number given on the e-card.',
  'The policyholder date of birth 01/02/1980 is on file.',
  'This policyholder ID is printed on the schedule card.',
  'The policyholder is Ravi Example, customer number 4471 9920.',
  'The policyholder is RAVI EXAMPLE.',
  'The policyholder is Ravi.',
  'The policyholder is Ravi and may cancel the policy at any time.',
  'The policyholder is ravi example and may cancel the policy at any time.',
  'The policyholder is Mr. R. Example.',
  'The policyholder shall be EXAMPLE PERSON from the city.',
  'The policyholder is रवि उदाहरण.',
  'The policyholder may be Mr. Example for the purpose of this policy.',
  'The policyholder may write to ravi.example@example.com for updates.',
  'The policyholder shall pay the premium of Rs 18,450 every year.',
  'The policyholder\'s address: 12 Example Road, Example City.',
];
const OWN_DROP = [
  'Policyholder: Example Person', 'Policyholder Name Example Person', 'The policyholder\'s name: Example Person', 'Policyholder’s Name Example Person',
  'Policyholder ID EX99 printed on schedule card', 'Premium: Rs. 12,345', 'Total Premium 18,450', 'Annual premium of Rs 9,999 paid on 01/04/2025',
  'Premium payable Rs.4500', 'Installment premium - 2,000 per month', 'Policy Schedule for Example Person', 'Policy Number P/123/456',
  'Date of commencement 01/04/2025', 'Insured member Example Child', 'Nominee: Example Kin', 'Proposer Example Person aged 45', 'Mobile 98xxxxxx01',
  'The policyholder premium is payable every year in advance.',
];
const OWN_KEEP = [P39A, 'There would be no refund of premium on cancellation on grounds of fraud.', P40E, 'The Policyholder shall be entitled to a refund on a short period scale after cancellation.'];

test('insurer tier keeps the cancel and notice rule sentences and the W4c must-pass rows', () => {
  for (const line of [...OWN_KEEP, P39B, ...W4C_PASS]) assert.equal(insurerWindowBlocked(line), false, line);
});

test('insurer tier still drops every W4c must-drop row, every own probe and the W4b premium row', () => {
  for (const line of [...W4C_DROP, ...OWN_DROP]) assert.equal(insurerWindowBlocked(line), true, line);
});

test('insurer tier still drops premium values with a currency sign, a comma grouping or a label', () => {
  for (const line of ['The annual premium is Rs. 9,999 for the plan.', 'Premium for age 45 is ₹ 12000.', 'The premium of INR 5000 applies.', 'The premium is 1,23,456 per year.', 'Net premium: payable monthly.']) {
    assert.equal(insurerWindowBlocked(line), true, line);
  }
});

test('own tier is unchanged: the same sentences still hold an identity label or look like a schedule', () => {
  for (const line of [P39A, P39B, P40E]) assert.equal(holdsIdentityLabel(line), true, line);
  assert.equal(looksLikeSchedule('', P39A), true);
  assert.equal(looksLikeSchedule('', P39B), true);
});

const sha = 'a'.repeat(64);
const body = (text) => ({ chunks: [{ id: 'c1', documentId: 'd1', pageNumber: 39, text }], documents: [{ documentId: 'd1', pages: [{ pageNumber: 39, pageSha256: sha }] }] });

test('insurerPackWindows returns the cancel sentences and drops a specimen schedule row from the same page', () => {
  const text = `${P39A} ${P39B}\nPolicyholder: Example Person Name, residing in the city.
${P40E}.
Annual premium of Rs 9,999 paid on the schedule.`;
  const lines = insurerPackWindows({ body: body(text), match: () => true, limit: 50 }).map(hit => hit.line).join('\n');
  assert.match(lines, /7 days’ written notice/);
  assert.match(lines, /15 days’ written notice/);
  assert.match(lines, /instalment premium due not received/);
  assert.doesNotMatch(lines, /Example Person/);
  assert.doesNotMatch(lines, /9,999/);
});

test('digest validator: insurer line with cancel and premium wording passes, the same text from own_pdf is rejected', () => {
  const quote = 'The Policyholder may cancel this Policy by giving 7 days’ written notice and the Company shall refund a pro-rata premium.';
  const entry = source => ({ source, text: quote, page: 39, documentId: 'd1', versionId: source === 'own_pdf' ? null : 'v1' });
  const ctx = {
    sections: [{ key: 'waiting', topics: ['initial_waiting'] }],
    sources: new Map([['ip:d1:39', entry('insurer_wording')], ['op:c1', entry('own_pdf')]]),
  };
  const line = ref => ({ section: 'waiting', sub: 'initial', topic: 'initial_waiting', ref, quote, statement: 'Cancel with 7 days written notice, pro-rata refund.', status: 'extracted_unverified' });
  assert.deepEqual(validateLines([line('ip:d1:39')], ctx).dropped, {});
  assert.deepEqual(validateLines([line('op:c1')], ctx).dropped, { identity_label: 1 });
  const schedule = { ...ctx, sources: new Map([['ip:d1:39', { ...entry('insurer_wording'), text: 'Policyholder: Example Person Name. Premium: Rs. 12,345.' }]]) };
  const row = { ...line('ip:d1:39'), quote: 'Policyholder: Example Person Name.', statement: 'Policyholder row.' };
  assert.deepEqual(validateLines([row], schedule).dropped, { identity_label: 1 });
});

test('insurer tier drops specimen value rows but keeps schedule labels used in rule prose', () => {
  for (const line of ['Sum Insured: 5,00,000', 'Policy Period: 01/04/2025 to 31/03/2026', 'Policy Period 01-Apr-2025 to 31-Mar-2026 Sum Insured 500000']) {
    assert.equal(insurerWindowBlocked(line), true, line);
  }
  for (const line of [P39A, 'The cover continues at any time during the Policy Period, subject to the terms of this Policy.']) {
    assert.equal(insurerWindowBlocked(line), false, line);
  }
  const rows = insurerPackWindows({ body: body(`${P39A}\nSum Insured: 5,00,000\nPolicy Period: 01/04/2025 to 31/03/2026`), match: () => true, limit: 50 }).map(hit => hit.line).join('\n');
  assert.match(rows, /7 days’ written notice/);
  assert.doesNotMatch(rows, /5,00,000|31\/03\/2026/);
});

test('digest validator: statement is always strict, an insurer quote stays at the insurer tier', () => {
  const quote = 'The Policyholder may cancel this Policy by giving 7 days’ written notice and the Company shall refund a pro-rata premium.';
  const ctx = {
    sections: [{ key: 'waiting', topics: ['initial_waiting'] }],
    sources: new Map([['ip:d1:39', { source: 'insurer_wording', text: quote, page: 39, documentId: 'd1', versionId: 'v1' }]]),
  };
  const line = statement => ({ section: 'waiting', sub: 'initial', topic: 'initial_waiting', ref: 'ip:d1:39', quote, statement, status: 'extracted_unverified' });
  for (const statement of ['Refund of premium on cancellation.', 'The Policyholder may cancel with 7 days written notice.']) {
    assert.deepEqual(validateLines([line(statement)], ctx).dropped, { identity_label: 1 }, statement);
  }
  assert.deepEqual(validateLines([line('Cancel with 7 days written notice, pro-rata refund.')], ctx).dropped, {});
});
