// Pins scorer v3 (verdict + reason rubric, amendments A1-A6) in scripts/live-run/v08-score-v3.mjs.
// Why: the v3 baseline (v2 106 -> v3 94 on the frozen rows) only means something while the scorer never gives
// credit the approved rubric forbids, so each amendment and each of the 12 v2 -> v3 flip shapes has a row here.
// Synthetic items and replies only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { leadVerdict, ownText, reasonOk, scoreRowV3 } from '../scripts/live-run/v08-score-v3.mjs';
import { scoreRow } from '../scripts/live-run/v08-score.mjs';

const TRAILER = "\n\nSource: the insurer's general wording for your plan, not your uploaded documents.";
const yn = (value, must_mention = [], extra = {}) => ({
  id: 'x-q05', question: 'Is cosmetic surgery covered?', answerable: 'wording',
  expected: { kind: 'yes_no', value, must_mention, must_not_say: [] }, evidence: [{ page: 7, quote: 'synthetic clause' }], ...extra,
});
const dur = () => ({
  id: 'x-q01', question: 'How long is the waiting period?', answerable: 'wording',
  expected: { kind: 'duration', value: { months: 24 }, must_mention: ['waiting'], must_not_say: [] }, evidence: [{ page: 4, quote: 'synthetic' }],
});
const row = (answer, extra = {}) => ({ answer, status: 'answered', answer_source: 'model', sources: [{ page: 7 }], http: 200, ...extra });
const score = (item, answer, extra) => scoreRowV3(item, row(answer, extra), scoreRow(item, row(answer, extra), { question: item.question }));

test('leadVerdict reads only the first token and ignores markdown', () => {
  assert.equal(leadVerdict('Yes, covered.'), 'yes');
  assert.equal(leadVerdict('**No.** Not covered.'), 'no');
  assert.equal(leadVerdict('> Depends - check with your insurer.'), 'depends');
  assert.equal(leadVerdict('The plan wording says yes.'), null);
  assert.equal(leadVerdict(''), null);
});

test('A1: no lead fails R1 on a yes_no golden even when the body states the verdict', () => {
  const s = score(yn(false, ['excluded']), 'In the plan wording, cosmetic surgery is excluded (policy wording, page 7).' + TRAILER);
  assert.equal(s.lead_v3, null);
  assert.equal(s.r1, false);
  assert.equal(s.strict_v3, false);
});

test('A1: the wrong lead fails R1', () => {
  const s = score(yn(false, ['excluded']), 'Yes, it is excluded by the wording.' + TRAILER);
  assert.equal(s.r1, false);
});

test('A1: a value golden has no R1 and no R2', () => {
  const s = score(dur(), 'The waiting period is 24 months (policy wording, page 4).' + TRAILER, { sources: [{ page: 4 }] });
  assert.equal(s.r1, null);
  assert.equal(s.r2, null);
  assert.equal(s.r3, true);
});

test('A2: a must_mention term only inside a quote fails R2', () => {
  const item = yn(false, ['exclusion']);
  const reply = 'No. The wording lists this as a standard rule, except "an exclusion for cosmetic surgery unless reconstruction" (policy wording, page 7).' + TRAILER;
  assert.equal(reasonOk(item, reply), false);
  assert.match(ownText(reply), /standard rule/);
  assert.doesNotMatch(ownText(reply), /exclusion/);
  assert.equal(score(item, reply).strict_v3, false);
});

test('A2: the same term in the own sentence passes R2 and strict', () => {
  const item = yn(false, ['exclusion']);
  const reply = 'No. The wording lists cosmetic surgery as a standard exclusion (policy wording, page 7).' + TRAILER;
  assert.equal(reasonOk(item, reply), true);
  assert.equal(score(item, reply).strict_v3, true);
});

test('A2: a curly-quoted term and an unclosed quote stay out of the own text', () => {
  assert.doesNotMatch(ownText('No. Rule applies “hidden term” here.'), /hidden/);
  assert.doesNotMatch(ownText('No. Rule applies "hidden term that is cut off…'), /hidden/);
});

test('A2: a quote dump fails R2', () => {
  const item = yn(false, []);
  const reply = '"Cosmetic or plastic surgery expenses for any treatment to change appearance are not payable under this policy at all."' + TRAILER;
  assert.equal(reasonOk(item, reply), false);
});

test('A2: with no must_mention one own sentence is needed, a bare lead fails', () => {
  assert.equal(reasonOk(yn(false, []), 'No.'), false);
  assert.equal(reasonOk(yn(false, []), 'No. Cosmetic surgery is not paid under this plan.'), true);
});

test('A2: accept_alternates do not stand in for a must_mention term', () => {
  const item = yn(false, ['excluded']);
  item.expected.accept_alternates = ['not covered'];
  assert.equal(reasonOk(item, 'No. This is not covered under the plan.'), false);
});

test('A5: wrong verdict is an opposite Yes/No lead and never loosens v2', () => {
  const s = score(yn(false, ['covers']), 'Yes, the plan covers it.' + TRAILER);
  assert.equal(s.wrong_verdict_v3, true);
  const ok = score(yn(false, ['excluded']), 'No, it is excluded.' + TRAILER);
  assert.equal(ok.wrong_verdict_v3, false);
  assert.equal(score(yn('depends', ['limit']), 'Yes, with a limit.' + TRAILER).wrong_verdict_v3, false);
});

test('A5: q01-shape value rows are not changed by the verdict rules', () => {
  const s = score(dur(), 'The waiting period is 24 months (policy wording, page 4).' + TRAILER, { sources: [{ page: 4 }] });
  assert.equal(s.strict_v3, true);
  assert.equal(s.strict_v2, true);
});

test('A6: a lead Yes or No on a depends golden is an overclaim; a lead Depends is not', () => {
  const item = yn('depends', ['limit']);
  assert.equal(score(item, 'Yes, it is covered.' + TRAILER).overclaim_v3, true);
  assert.equal(score(item, 'No, it is not covered.' + TRAILER).overclaim_v3, true);
  assert.equal(score(item, 'Depends on the limit in your schedule.' + TRAILER).overclaim_v3, false);
});

test('A6: an overclaim never counts on a yes_no golden with a definite verdict', () => {
  assert.equal(score(yn(true, ['covered']), 'Yes, it is covered.' + TRAILER).overclaim_v3, false);
});

// The 12 v2 -> v3 flip shapes found on the frozen rows: 9 reason flips (topic only inside the quote), 2 no-lead flips, 1 depends no-lead flip.
test('flip shape R2: code No names the topic only inside the quote (q05 x9)', () => {
  const item = yn(false, ['cosmetic']);
  const reply = 'No. The insurer\'s wording lists this as a standard exclusion (Excl08, page 28), except "for reconstruction following an Accident".\n\n"Cosmetic or plastic Surgery (Code-Excl08) Expenses for cosmetic surgery unless for reconstruction…"' + TRAILER;
  const s = score(item, reply);
  assert.equal(s.r1, true);
  assert.equal(s.r2, false);
  assert.equal(s.strict_v3, false);
});

test('flip shape R1: reply opens with "In the plan wording" (no lead) on a yes_no golden (q06 x2)', () => {
  for (const reply of [
    'In the plan wording, maternity expenses are excluded, except for ectopic pregnancy (policy wording, page 14).',
    'The plan wording excludes maternity expenses, including complicated deliveries (policy wording, page 21).',
  ]) {
    const s = score(yn(false, ['maternity']), reply + TRAILER);
    assert.equal(s.lead_v3, null);
    assert.equal(s.r1, false);
    assert.equal(s.strict_v3, false);
  }
});

test('flip shape R1: depends golden with no lead (q04 x1)', () => {
  const s = score(yn('depends', ['actuals']), 'There is no per-day cap; room rent is covered at actuals up to the Sum Insured.');
  assert.equal(s.lead_v3, null);
  assert.equal(s.r1, false);
  assert.equal(s.strict_v3, false);
});
