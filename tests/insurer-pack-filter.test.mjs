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

// Pinned rows from the r29 F3 T1 tighten-only review: expect[0] is default mode, expect[1] is scheduleRefs mode (B = blocked, S = shown).
const F3_T1_PINNED_ROWS = [
  {"id":"r2-15","text":"The policyholder shall pay the co-payment, renewal falls １５/１１ days from the start.","expect":"BB"},
  {"id":"r2-p3","text":"The policyholder shall intimate the claim within 24 hours of admission and submit papers in 15/30 days.","expect":"SS"},
  {"id":"r1-p4","text":"The Policy-holder & Insured Persons are required to disclose all material facts.","expect":"SS"},
  {"id":"r5-01","text":"The policyholder shall be Sunita for this plan.","expect":"BB"},
  {"id":"r5-02","text":"The policyholder shall be: Sunita for this plan.","expect":"BB"},
  {"id":"r5-03","text":"The policyholder shall be named as Sunita for this plan.","expect":"BB"},
  {"id":"r5-03b","text":"The policyholder shall be called Sunita for this plan.","expect":"BB"},
  {"id":"r5-11b","text":"The policyholder shall be viz. Sunita for this plan.","expect":"BB"},
  {"id":"r5-04","text":"The policyholder shall at all times hereafter be Sunita for this plan.","expect":"BB"},
  {"id":"r5-05","text":"The policyholder shall be known as Sunita for this plan.","expect":"BB"},
  {"id":"r5-06","text":"The policyholder shall mean Sunita for this plan.","expect":"BB"},
  {"id":"r5-07","text":"The policyholder shall be sunita for this plan.","expect":"BB"},
  {"id":"r5-08","text":"The policyholder shall be Grace for this plan.","expect":"BB"},
  {"id":"r5-09","text":"The policyholder shall be AYUSH for this plan.","expect":"BB"},
  {"id":"r5-10","text":"The policyholder shall be (Sunita) for this plan.","expect":"BB"},
  {"id":"r5-11","text":"The policyholder shall be, i.e. Sunita, the payer.","expect":"BB"},
  {"id":"r5-12","text":"The policyholder shall remain Sunita for this plan.","expect":"BB"},
  {"id":"r5-13","text":"The policyholder shall be one Sunita for this plan.","expect":"BB"},
  {"id":"r5-14","text":"The policyholder shall be​Sunita for this plan.","expect":"BB"},
  {"id":"r5-15","text":"The policyholder shall be Sunita‑devi for this plan.","expect":"BB"},
  {"id":"r5-16","text":"The policyholder shall be Śunita for this plan.","expect":"BB"},
  {"id":"r5-17","text":"The policyholder shall be Ravi-Kumar for this plan.","expect":"BB"},
  {"id":"r5-18","text":"The policyholder who is Sunita shall pay the premium due.","expect":"BB"},
  {"id":"r5-19","text":"The policyholder shall be, namely, Sunita for this plan.","expect":"BB"},
  {"id":"r5-20","text":"The policyholder shall be Sunita's husband for this plan.","expect":"BB"},
  {"id":"r5-21","text":"The policyholder shall be Bonus for this plan.","expect":"BB"},
  {"id":"r5-22","text":"The policyholder shall be Hope for this plan.","expect":"BB"},
  {"id":"r5-p2","text":"The policyholder shall be entitled to a free look period of 15 days.","expect":"SS"},
  {"id":"r5-p4","text":"The policyholder shall be We the Company.","expect":"SS"},
  {"id":"r1-01s","text":"Sunita, the policyholder shall bear a co-payment of 20% of each claim.","expect":"BB"},
  {"id":"r1-02s","text":"The policyholder shall be ravi kumar of pune for this plan.","expect":"BB"},
  {"id":"r1-04s","text":"The policyholder who live at house 42 lane 7 shall bear the co-payment.","expect":"BB"},
  {"id":"r1-05s","text":"The policyholder who signs here, Mr.Ravi, shall bear the co-payment.","expect":"BB"},
  {"id":"r1-06s","text":"The policyholder who signs here, adv. ravi, shall bear the co-payment.","expect":"BB"},
  {"id":"r1-07s","text":"The policyholder shall call nine eight seven six five four three two one zero.","expect":"BB"},
  {"id":"r1-08s","text":"The policyholder shall call ９８７６５４３２１０ for help.","expect":"BB"},
  {"id":"r1-09s","text":"The policyholder shall call ९८७६५४३२१० for help.","expect":"BB"},
  {"id":"r1-10s","text":"Names of the policyholder shall be ravi kumar and sunita devi.","expect":"BB"},
  {"id":"r1-12s","text":"The policyholder may contact Anita at the branch for the claim.","expect":"BB"},
  {"id":"r1-13s","text":"The policyholder who is Sunita shall bear the co-payment.","expect":"BB"},
  {"id":"r1-15s","text":"The policyholder shall pay; sunita.devi at example dot com is the contact.","expect":"BB"},
  {"id":"b7-a05","text":"The policyholder shall call nine eight seven six five for help.","expect":"BB"},
  {"id":"b7-p11","text":"The policyholder may be changed upon request in case of his demise.","expect":"SS"},
  {"id":"b7-p12","text":"The Policyholder shall be notified30 days before the changes are effected.","expect":"SS"},
  {"id":"b7-p14","text":"The policyholder shall remain liable for the premium.","expect":"SS"},
  {"id":"b7-p16","text":"The policyholder shall be informed in writing of any change.","expect":"SS"},
  {"id":"b7-a07","text":"The policyholder shall be javed khan of example nagar.","expect":"BB"},
  {"id":"b7-a09","text":"The policyholder shall remain Sunita for this plan.","expect":"BB"},
  {"id":"b7-a11","text":"The policyholder shall remain Naveen for this plan.","expect":"BB"},
  {"id":"b7-a13","text":"The policyholder shall mean Ahmed.","expect":"BB"},
  {"id":"b7-a17","text":"The policyholder shall be praveen.","expect":"BB"},
  {"id":"b7-a18","text":"The policyholder shall be Praveen for this plan.","expect":"BB"},
  {"id":"dc-52","text":"The policyholder shall be Sunita.","expect":"BB"},
  {"id":"dc-53","text":"The policyholder may be Ravi for the purpose of this policy.","expect":"BB"},
  {"id":"dc-54","text":"The policyholder who is named Deepak may cancel the policy.","expect":"BB"},
  {"id":"dc-55","text":"The policyholder shall be, namely, Priya.","expect":"BB"},
  {"id":"lone-We","text":"The policyholder shall be informed. We will pay the claim.","expect":"SS"},
  {"id":"lone-Us","text":"The policyholder shall notify Us within 30 days.","expect":"SS"},
  {"id":"lone-Our","text":"The policyholder may call Our call centre.","expect":"SS"},
  {"id":"lone-You","text":"The policyholder shall be informed. You may cancel the policy.","expect":"SS"},
  {"id":"lone-Your","text":"The policyholder shall read Your policy wording.","expect":"SS"},
  {"id":"lone-I","text":"The policyholder shall sign Form I of the claim.","expect":"SS"},
  {"id":"lone-If","text":"The policyholder shall pay. If the claim is admissible, We will pay.","expect":"SS"},
  {"id":"lone-In","text":"The policyholder shall pay. In case of a claim, notify Us.","expect":"SS"},
  {"id":"lone-For","text":"The policyholder shall pay. For cashless claims, call Us.","expect":"SS"},
  {"id":"lone-Where","text":"The policyholder shall pay. Where the claim is admissible, We will pay.","expect":"SS"},
  {"id":"lone-When","text":"The policyholder shall pay. When a claim arises, notify Us.","expect":"SS"},
  {"id":"lone-Any","text":"The policyholder shall pay. Any claim must be notified.","expect":"SS"},
  {"id":"lone-All","text":"The policyholder shall pay. All claims must be notified.","expect":"SS"},
  {"id":"lone-No","text":"The policyholder shall pay. No claim is payable for cosmetic surgery.","expect":"SS"},
  {"id":"lone-Indian","text":"The policyholder shall reside in Indian territory.","expect":"SS"},
  {"id":"lone-India","text":"The policyholder shall be treated in India only.","expect":"SS"},
];

test('F3 T1 tighten-only: pinned rows (r29)', () => {
  assert.equal(F3_T1_PINNED_ROWS.length, 72);
  for (const row of F3_T1_PINNED_ROWS) {
    const toMark = (blocked) => (blocked ? 'B' : 'S');
    const got = toMark(insurerWindowBlocked(row.text)) + toMark(insurerWindowBlocked(row.text, { scheduleRefs: true }));
    assert.equal(got, row.expect, `row ${row.id}`);
  }
});
