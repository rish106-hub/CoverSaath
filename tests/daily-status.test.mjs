// Tests for the end-of-day project status generator (scripts/status/daily-status.mjs).
// All fixtures are synthetic; no test calls the real gh CLI.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyCommit, dayBounds, postDailyStatus, progress, renderDaily, renderLog, statusFor
} from '../scripts/status/daily-status.mjs';

const issue = (number, { createdAt = '2026-12-01T06:00:00Z', closedAt = null, stateReason = closedAt ? 'COMPLETED' : '', milestone = null } = {}) => ({
  number,
  title: `Launch item ${number}`,
  url: `https://example.test/issues/${number}`,
  state: closedAt ? 'CLOSED' : 'OPEN',
  stateReason,
  createdAt,
  closedAt,
  milestone
});

const pull = (number, mergedAt, closes = []) => ({
  number,
  title: `Change ${number}`,
  url: `https://example.test/pull/${number}`,
  mergedAt,
  closingIssuesReferences: closes.map((ref) => ({ number: ref, url: `https://github.com/rish106-hub/CoverSaath/issues/${ref}` }))
});

const repositories = (backend = [], frontend = [], website = []) => [
  { repository: 'rish106-hub/CoverSaath', pulls: backend },
  { repository: 'rish106-hub/CoverSaath-Frontend', pulls: frontend },
  { repository: 'rish106-hub/Knowvia_website', pulls: website }
];

test('a day runs from IST midnight to IST midnight', () => {
  const { startMs, endMs } = dayBounds('2026-12-07');
  assert.equal(new Date(startMs).toISOString(), '2026-12-06T18:30:00.000Z');
  assert.equal(new Date(endMs).toISOString(), '2026-12-07T18:30:00.000Z');

  const body = renderDaily({
    day: '2026-12-07',
    issues: [],
    pullsByRepository: repositories([pull(1, '2026-12-07T18:29:59Z'), pull(2, '2026-12-07T18:30:00Z')])
  });
  assert.match(body, /\*\*Merged today:\*\* 1 PRs/);
  assert.match(body, /\[#1\]/);
  assert.doesNotMatch(body, /\[#2\]/);
});

test('progress counts issues that existed and were closed by the end of the day', () => {
  const issues = [
    issue(1, { closedAt: '2026-12-07T10:00:00Z' }),
    issue(2),
    issue(3, { closedAt: '2026-12-08T10:00:00Z' }),
    issue(4, { createdAt: '2026-12-08T06:00:00Z' })
  ];
  const result = progress(issues, '2026-12-07');
  assert.equal(result.total, 3);
  assert.equal(result.closed, 1);
  assert.equal(result.pct, 33.3);
  assert.deepEqual(result.openIssues.map((item) => item.number), [2, 3]);
  assert.deepEqual(result.closedToday.map((item) => item.number), [1]);
});

test('progress and delta print n/a when no launch issue existed', () => {
  assert.equal(progress([], '2026-12-07').pct, null);
  const empty = renderDaily({ day: '2026-12-07', issues: [], pullsByRepository: repositories() });
  assert.match(empty, /0\/0 issues closed \(n\/a\), n\/a points today, 0 open/);
  assert.match(empty, /### PRs merged\nnone/);

  const firstDay = renderDaily({
    day: '2026-12-07',
    issues: [issue(1, { createdAt: '2026-12-07T06:00:00Z' })],
    pullsByRepository: repositories()
  });
  assert.match(firstDay, /0\/1 issues closed \(0\.0%\), n\/a points today, 1 open/);
});

test('delta is the signed change in percentage points', () => {
  const issues = [issue(1, { closedAt: '2026-12-07T10:00:00Z' }), issue(2)];
  const body = renderDaily({ day: '2026-12-07', issues, pullsByRepository: repositories() });
  assert.match(body, /1\/2 issues closed \(50\.0%\), \+50\.0 points today, 1 open/);
  assert.match(body, /\*\*Targeted:\*\* launch readiness 20 Dec 2026, 13 days left/);
});

test('status is COMPLETE, OFF_TRACK, AT_RISK or ON_TRACK', () => {
  const done = issue(1, { closedAt: '2026-12-05T10:00:00Z' });
  const overdue = issue(2, { milestone: { title: 'Late', dueOn: '2026-12-06T00:00:00Z' } });
  const dueToday = issue(3, { milestone: { title: 'Today', dueOn: '2026-12-07T00:00:00Z' } });
  assert.equal(statusFor([done], '2026-12-07'), 'COMPLETE');
  assert.equal(statusFor([done], '2026-12-21'), 'COMPLETE');
  assert.equal(statusFor([dueToday], '2026-12-20'), 'OFF_TRACK');
  assert.equal(statusFor([overdue], '2026-12-07'), 'AT_RISK');
  // The report covers the day up to 23:59, so an item still open on its due day is late.
  assert.equal(statusFor([dueToday], '2026-12-07'), 'AT_RISK');
  assert.equal(statusFor([], '2026-12-07'), 'ON_TRACK');
});

test('issues closed as not planned are outside launch scope', () => {
  const issues = [issue(1), issue(2, { closedAt: '2026-12-07T10:00:00Z', stateReason: 'NOT_PLANNED' })];
  const result = progress(issues, '2026-12-07');
  assert.equal(result.total, 1);
  assert.equal(result.closed, 0);
  assert.deepEqual(result.closedToday, []);
});

test('PR lines show linked issues or say none are linked, grouped and sorted', () => {
  const body = renderDaily({
    day: '2026-12-07',
    issues: [issue(9, { milestone: null })],
    pullsByRepository: repositories([
      pull(2, '2026-12-07T09:00:00Z'),
      pull(1, '2026-12-07T08:00:00Z', [5, 6])
    ])
  });
  assert.ok(body.startsWith('<!-- eod:2026-12-07 -->\n## End of day: 07 Dec 2026 (IST, up to 23:59)'));
  assert.match(body, /\*\*CoverSaath \(2\)\*\*\n- \[#1\]\(https:\/\/example\.test\/pull\/1\) Change 1 \(closes \[#5\]\([^)]+\), \[#6\]\([^)]+\)\)\n- \[#2\]\([^)]+\) Change 2 \(no linked issue\)/);
  assert.doesNotMatch(body, /CoverSaath-Frontend|Knowvia_website/);
  assert.match(body, /\[#9\]\([^)]+\) Launch item 9 \(no milestone\)/);
  assert.match(body, /### Launch issues closed today\nnone/);
});

test('the log covers every day from the first merged PR and excludes later merges', () => {
  const log = renderLog({
    day: '2026-12-07',
    issues: [issue(1, { createdAt: '2026-12-06T06:00:00Z', closedAt: '2026-12-07T10:00:00Z' })],
    pullsByRepository: repositories(
      [pull(1, '2026-12-05T08:00:00Z'), pull(3, '2026-12-09T08:00:00Z')],
      [pull(2, '2026-12-07T08:00:00Z')]
    )
  });
  assert.match(log, /- CoverSaath: 1\n- CoverSaath-Frontend: 1\n- Knowvia_website: 0/);
  assert.match(log, /\| 05 Dec 2026 \| 1 \| 0 \| 0\/0 \| n\/a \|/);
  assert.match(log, /\| 07 Dec 2026 \| 1 \| 0 \| 1\/1 \| 100\.0% \|/);
  assert.doesNotMatch(log, /\| 06 Dec 2026 \|/);
  assert.match(log, /## 06 Dec 2026\n\nnone/);
  assert.doesNotMatch(log, /pull\/3\b/);
});

// A fake gh runner keeps the posting path covered without any GitHub write.
function fakeGh(existingBodies) {
  const calls = [];
  const runGh = (args, input) => {
    const request = JSON.parse(input);
    calls.push({ args, request });
    if (request.query.startsWith('mutation')) return JSON.stringify({ data: {} });
    return JSON.stringify({ data: { node: { statusUpdates: { nodes: existingBodies.map((body) => ({ body })) } } } });
  };
  return { calls, runGh };
}

const update = { day: '2026-12-07', today: '2026-12-08', status: 'ON_TRACK', body: '<!-- eod:2026-12-07 -->\ntext' };

test('posting sends one mutation with the pinned fields', () => {
  const { calls, runGh } = fakeGh([]);
  assert.equal(postDailyStatus(update, runGh), 'posted');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, ['api', 'graphql', '--input', '-']);
  assert.deepEqual(calls[1].request.variables.input, {
    projectId: 'PVT_kwHOCtI7_s4BsvAG',
    status: 'ON_TRACK',
    startDate: '2026-12-07',
    targetDate: '2026-12-20',
    body: update.body
  });
});

test('posting skips a day that already has an update', () => {
  const { calls, runGh } = fakeGh(['<!-- eod:2026-12-07 -->\nearlier']);
  assert.equal(postDailyStatus(update, runGh), 'skipped');
  assert.equal(calls.length, 1);
});

test('posting refuses an unfinished day and an oversized body', () => {
  const { calls, runGh } = fakeGh([]);
  assert.throws(() => postDailyStatus({ ...update, day: '2026-12-08' }, runGh), /not finished/);
  assert.equal(calls.length, 0);
  assert.throws(() => postDailyStatus({ ...update, body: 'x'.repeat(60001) }, runGh), /60000/);
  assert.ok(calls.every((call) => !call.request.query.startsWith('mutation')));
});

test('titles cannot notify accounts from a public post', async () => {
  const { quoteMentions } = await import('../scripts/status/daily-status.mjs');
  assert.equal(quoteMentions('Bump @testing-library/jest-dom for @octocat'), 'Bump `@testing-library/jest-dom` for `@octocat`');
  assert.equal(quoteMentions('keep `@types/node` and a@b.test'), 'keep `@types/node` and a@b.test');
});

test('links into repositories outside the public list are left out', () => {
  const pulls = [{ number: 3, title: 'Change 3', url: 'https://example.test/pull/3', mergedAt: '2026-12-07T06:00:00Z',
    closingIssuesReferences: [{ number: 29, url: 'https://github.com/example/hidden/issues/29' }] }];
  const body = renderDaily({ day: '2026-12-07', issues: [], pullsByRepository: [{ repository: 'rish106-hub/CoverSaath', pulls }] });
  assert.match(body, /Change 3 \(linked issue not public\)/);
  assert.doesNotMatch(body, /hidden/);
});

test('an item still open at the end of its due day is AT_RISK, and the date comes from dueOn', () => {
  const due = issue(2, { milestone: { title: 'CE-A · Mon 9 Dec · Wrap-up', dueOn: '2026-12-09T00:00:00Z' } });
  assert.equal(statusFor([due], '2026-12-08'), 'ON_TRACK');
  assert.equal(statusFor([due], '2026-12-09'), 'AT_RISK');
  const body = renderDaily({ day: '2026-12-08', issues: [due], pullsByRepository: [] });
  assert.match(body, /\(CE-A · Wrap-up, due 09 Dec 2026\)/);
  assert.doesNotMatch(body, /Mon 9 Dec/);
});

const commit = (id, committedDate, { parents = 1, merged = [], headline = `Commit ${id}` } = {}) => ({
  oid: `${id}`.padEnd(40, '0'),
  committedDate,
  messageHeadline: headline,
  url: `https://example.test/commit/${id}`,
  parents: { totalCount: parents },
  associatedPullRequests: { nodes: merged.map((value) => ({ merged: value })) }
});

const commitRepositories = (backend = []) => [{ repository: 'rish106-hub/CoverSaath', commits: backend }];

test('a commit is via PR, a merge without PR, or direct', () => {
  assert.equal(classifyCommit(commit('a', '2026-12-07T06:00:00Z', { merged: [false, true] })), 'viaPr');
  assert.equal(classifyCommit(commit('b', '2026-12-07T06:00:00Z', { parents: 2, merged: [true] })), 'viaPr');
  assert.equal(classifyCommit(commit('c', '2026-12-07T06:00:00Z', { parents: 2, merged: [false] })), 'mergeNoPr');
  assert.equal(classifyCommit(commit('d', '2026-12-07T06:00:00Z', { merged: [false] })), 'direct');
  assert.equal(classifyCommit(commit('e', '2026-12-07T06:00:00Z')), 'direct');
});

test('the daily body lists only direct commits, oldest first, with mentions quoted', () => {
  const body = renderDaily({
    day: '2026-12-07',
    issues: [],
    pullsByRepository: repositories(),
    commitsByRepository: commitRepositories([
      commit('bbbbbbbb', '2026-12-07T09:00:00Z'),
      commit('aaaaaaaa', '2026-12-07T08:00:00Z', { headline: 'Thank @octocat' }),
      commit('cccccccc', '2026-12-07T07:00:00Z', { merged: [true] }),
      commit('dddddddd', '2026-12-07T07:00:00Z', { parents: 2 })
    ])
  });
  assert.match(body, /\*\*Merged today:\*\* 0 PRs\n\n\*\*Direct commits \(no PR\):\*\* 2\n/);
  assert.match(body, /### Direct commits \(no PR\)\n\*\*CoverSaath \(2\)\*\*\n- \[aaaaaaa\]\(https:\/\/example\.test\/commit\/aaaaaaaa\) Thank `@octocat`\n- \[bbbbbbb\]\([^)]+\) Commit bbbbbbbb\n\nProgress = /);
  assert.doesNotMatch(body, /cccccccc|dddddddd/);
  assert.ok(body.endsWith('Label history is not tracked. Direct commits are dated by commit date.'));
});

test('a direct commit belongs to the IST day that ends at 18:30Z', () => {
  const body = renderDaily({
    day: '2026-12-07',
    issues: [],
    pullsByRepository: repositories(),
    commitsByRepository: commitRepositories([
      commit('inside00', '2026-12-07T18:29:59Z'),
      commit('outside0', '2026-12-07T18:30:00Z')
    ])
  });
  assert.match(body, /\*\*Direct commits \(no PR\):\*\* 1\n/);
  assert.match(body, /commit\/inside00/);
  assert.doesNotMatch(body, /commit\/outside0/);
});

test('the log reconciles commit totals and starts at the earliest commit', () => {
  const log = renderLog({
    day: '2026-12-07',
    issues: [],
    pullsByRepository: repositories([pull(1, '2026-12-06T08:00:00Z')]),
    commitsByRepository: commitRepositories([
      commit('viapr000', '2026-12-04T08:00:00Z', { merged: [true] }),
      commit('direct00', '2026-12-05T08:00:00Z'),
      commit('merge000', '2026-12-06T08:00:00Z', { parents: 2 }),
      commit('later000', '2026-12-08T08:00:00Z')
    ])
  });
  assert.ok(log.startsWith('# Merged PR and commit log up to 07 Dec 2026 (IST)\n'));
  assert.match(log, /\| Repository \| Commits on default branch \| Via PR \| Direct \| Merge commits without PR \|\n\| --- \| --- \| --- \| --- \| --- \|\n\| CoverSaath \| 3 \| 1 \| 1 \| 1 \|/);
  assert.match(log, /\| Date \| PRs merged \| Direct commits \| Launch closed\/total \| % \|/);
  assert.match(log, /\| 05 Dec 2026 \| 0 \| 1 \| 0\/0 \| n\/a \|/);
  assert.doesNotMatch(log, /\| 04 Dec 2026 \|/);
  assert.match(log, /## 04 Dec 2026\n\nnone\n\n## 05 Dec 2026\n\nnone\n\n\*\*Direct commits\*\*\n\n\*\*CoverSaath \(1\)\*\*\n- \[direct0\]/);
  assert.doesNotMatch(log, /viapr000|merge000|later000/);
});
