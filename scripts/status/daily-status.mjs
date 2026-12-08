#!/usr/bin/env node
// End-of-day project status for the 20 Dec 2026 launch, plus the full merged-PR and commit log.
// Why it exists: the owner reads one daily update on the public GitHub Project, and every
// number in it must come from live gh output (missing data prints "n/a", never a guess).
//
// Usage:
//   node scripts/status/daily-status.mjs [--day YYYY-MM-DD]            print status and body
//   node scripts/status/daily-status.mjs [--day YYYY-MM-DD] --post     publish the status update
//   node scripts/status/daily-status.mjs [--day YYYY-MM-DD] --history [--out PATH]   full PR and commit log
// --day is an IST calendar day and defaults to yesterday in IST.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';

const PULL_REPOSITORIES = ['rish106-hub/CoverSaath', 'rish106-hub/CoverSaath-Frontend', 'rish106-hub/Knowvia_website'];
const LAUNCH_REPOSITORY = 'rish106-hub/CoverSaath';
const LAUNCH_LABEL = 'release:2026-12-20';
const LAUNCH_DAY = '2026-12-20';
const PROJECT_ID = 'PVT_kwHOCtI7_s4BsvAG';
const BODY_LIMIT = 60000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// All date arithmetic is on UTC instants with a fixed offset, so the result is the same on an
// IST laptop and a UTC CI runner. endMs is exclusive: it is the next day's IST midnight.
export function dayBounds(day) {
  const startMs = Date.parse(`${day}T00:00:00+05:30`);
  return { startMs, endMs: startMs + DAY_MS };
}

const istDayOf = (instantMs) => new Date(instantMs + IST_OFFSET_MS).toISOString().slice(0, 10);
const shiftDay = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const displayDay = (day) => `${day.slice(8)} ${MONTHS[Number(day.slice(5, 7)) - 1]} ${day.slice(0, 4)}`;
const shortName = (repository) => repository.split('/')[1];
const formatPct = (pct) => (pct === null ? 'n/a' : `${pct.toFixed(1)}%`);
const issueLink = (issue) => `[#${issue.number}](${issue.url})`;
// Hand-typed dates in milestone titles can name the wrong weekday, so the date comes from dueOn.
const milestoneLabel = (milestone) => {
  if (!milestone) return 'no milestone';
  const name = milestone.title.replace(/(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2} [A-Z][a-z]{2} · /, '');
  return milestone.dueOn ? `${name}, due ${displayDay(milestone.dueOn.slice(0, 10))}` : name;
};
// A bare @name in a title would notify that account from a public post; code spans do not.
export const quoteMentions = (title) => title.replace(/(?<![\w`])@[\w-]+(\/[\w.-]+)?/g, '`$&`');

const isWithin = (timestamp, { startMs, endMs }) => {
  const instant = Date.parse(timestamp);
  return instant >= startMs && instant < endMs;
};

// Open and closed are derived from timestamps, not the current state, so a past day reads
// the same no matter when the report is generated.
export function progress(issues, day) {
  const bounds = dayBounds(day);
  const existing = issues.filter((issue) => issue.stateReason !== 'NOT_PLANNED' && Date.parse(issue.createdAt) < bounds.endMs);
  const isClosed = (issue) => Boolean(issue.closedAt) && Date.parse(issue.closedAt) < bounds.endMs;
  const closed = existing.filter(isClosed).length;
  return {
    total: existing.length,
    closed,
    pct: existing.length === 0 ? null : Math.round((closed / existing.length) * 1000) / 10,
    openIssues: existing.filter((issue) => !isClosed(issue)).sort((a, b) => a.number - b.number),
    closedToday: existing
      .filter((issue) => issue.closedAt && isWithin(issue.closedAt, bounds))
      .sort((a, b) => Date.parse(a.closedAt) - Date.parse(b.closedAt))
  };
}

export function statusFor(issues, day) {
  const { total, openIssues } = progress(issues, day);
  if (total > 0 && openIssues.length === 0) return 'COMPLETE';
  if (day >= LAUNCH_DAY) return 'OFF_TRACK';
  const overdue = openIssues.some((issue) => issue.milestone?.dueOn && issue.milestone.dueOn.slice(0, 10) <= day);
  return overdue ? 'AT_RISK' : 'ON_TRACK';
}

function mergedOn(pullsByRepository, day) {
  const bounds = dayBounds(day);
  return pullsByRepository.map(({ repository, pulls }) => ({
    repository,
    pulls: pulls
      .filter((pull) => isWithin(pull.mergedAt, bounds))
      .sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt))
  }));
}

const countPulls = (groups) => groups.reduce((sum, group) => sum + group.pulls.length, 0);

function pullLines(groups) {
  const sections = groups.filter((group) => group.pulls.length > 0).map(({ repository, pulls }) => {
    const lines = pulls.map((pull) => {
      // Links into repositories outside this list (private ones) are left out of public output.
      const linked = (pull.closingIssuesReferences ?? []).filter((issue) =>
        PULL_REPOSITORIES.some((name) => issue.url.startsWith(`https://github.com/${name}/`)));
      const unlinked = (pull.closingIssuesReferences ?? []).length === 0 ? 'no linked issue' : 'linked issue not public';
      const suffix = linked.length === 0 ? unlinked : `closes ${linked.map(issueLink).join(', ')}`;
      return `- ${issueLink(pull)} ${quoteMentions(pull.title)} (${suffix})`;
    });
    return [`**${shortName(repository)} (${pulls.length})**`, ...lines].join('\n');
  });
  return sections.length === 0 ? 'none' : sections.join('\n\n');
}

// Any merged PR wins over the parent count, so a PR merge commit is never counted twice. A merge
// commit without a PR is kept apart from direct work because it adds no change of its own to list.
export function classifyCommit(commit) {
  if (commit.associatedPullRequests?.nodes.some((pull) => pull.merged)) return 'viaPr';
  return commit.parents?.totalCount >= 2 ? 'mergeNoPr' : 'direct';
}

function directCommitsOn(commitsByRepository, day) {
  const bounds = dayBounds(day);
  return commitsByRepository.map(({ repository, commits }) => ({
    repository,
    commits: commits
      .filter((commit) => classifyCommit(commit) === 'direct' && isWithin(commit.committedDate, bounds))
      .sort((a, b) => Date.parse(a.committedDate) - Date.parse(b.committedDate))
  }));
}

const countCommits = (groups) => groups.reduce((sum, group) => sum + group.commits.length, 0);

function commitLines(groups) {
  const sections = groups.filter((group) => group.commits.length > 0).map(({ repository, commits }) => [
    `**${shortName(repository)} (${commits.length})**`,
    ...commits.map((commit) => `- [${commit.oid.slice(0, 7)}](${commit.url}) ${quoteMentions(commit.messageHeadline)}`)
  ].join('\n'));
  return sections.length === 0 ? 'none' : sections.join('\n\n');
}

export function renderDaily({ day, issues, pullsByRepository, commitsByRepository = [] }) {
  const today = progress(issues, day);
  const before = progress(issues, shiftDay(day, -1));
  const delta = today.pct === null || before.pct === null ? null : today.pct - before.pct;
  const deltaText = delta === null ? 'n/a' : `${delta < 0 ? '' : '+'}${delta.toFixed(1)}`;
  const daysLeft = Math.round((dayBounds(LAUNCH_DAY).startMs - dayBounds(day).startMs) / DAY_MS);
  const merged = mergedOn(pullsByRepository, day);
  const direct = directCommitsOn(commitsByRepository, day);
  const list = (items, line) => (items.length === 0 ? 'none' : items.map(line).join('\n'));

  return [
    `<!-- eod:${day} -->`,
    `## End of day: ${displayDay(day)} (IST, up to 23:59)`,
    '',
    `**Targeted:** launch readiness 20 Dec 2026, ${daysLeft} days left`,
    '',
    `**Launch progress:** ${today.closed}/${today.total} issues closed (${formatPct(today.pct)}), ${deltaText} points today, ${today.openIssues.length} open`,
    '',
    `**Merged today:** ${countPulls(merged)} PRs`,
    '',
    `**Direct commits (no PR):** ${countCommits(direct)}`,
    '',
    '### Launch issues closed today',
    list(today.closedToday, (issue) => `- ${issueLink(issue)} ${quoteMentions(issue.title)}`),
    '',
    '### Still open for launch',
    list(today.openIssues, (issue) => `- ${issueLink(issue)} ${quoteMentions(issue.title)} (${milestoneLabel(issue.milestone)})`),
    '',
    '### PRs merged',
    pullLines(merged),
    '',
    '### Direct commits (no PR)',
    commitLines(direct),
    '',
    `Progress = closed / all issues labelled ${LAUNCH_LABEL} that existed that day. Label history is not tracked. Direct commits are dated by commit date.`
  ].join('\n');
}

export function renderLog({ day, issues, pullsByRepository, commitsByRepository = [] }) {
  const { endMs } = dayBounds(day);
  const included = pullsByRepository.map(({ repository, pulls }) => ({
    repository,
    pulls: pulls.filter((pull) => Date.parse(pull.mergedAt) < endMs)
  }));
  const chronological = included
    .flatMap(({ repository, pulls }) => pulls.map((pull) => ({ ...pull, repository })))
    .sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
  const includedCommits = commitsByRepository.map(({ repository, commits }) => ({
    repository,
    commits: commits.filter((commit) => Date.parse(commit.committedDate) < endMs)
  }));
  const reconciliationRows = includedCommits.map(({ repository, commits }) => {
    const counts = { viaPr: 0, direct: 0, mergeNoPr: 0 };
    for (const commit of commits) counts[classifyCommit(commit)] += 1;
    return `| ${shortName(repository)} | ${commits.length} | ${counts.viaPr} | ${counts.direct} | ${counts.mergeNoPr} |`;
  });
  const describe = (pull) => (pull
    ? `[${shortName(pull.repository)} #${pull.number}](${pull.url}) ${quoteMentions(pull.title)} (${displayDay(istDayOf(Date.parse(pull.mergedAt)))})`
    : 'n/a');

  const rows = [];
  const dailySections = [];
  // A repository can have commits before its first PR, so commits of every class open the range.
  const activityInstants = [
    ...chronological.map((pull) => Date.parse(pull.mergedAt)),
    ...includedCommits.flatMap(({ commits }) => commits.map((commit) => Date.parse(commit.committedDate)))
  ];
  const firstDay = activityInstants.length === 0
    ? null
    : istDayOf(activityInstants.reduce((earliest, instant) => Math.min(earliest, instant)));
  for (let current = firstDay; current !== null && current <= day; current = shiftDay(current, 1)) {
    const merged = mergedOn(included, current);
    const direct = directCommitsOn(includedCommits, current);
    const { total, closed, pct, closedToday } = progress(issues, current);
    if (countPulls(merged) > 0 || countCommits(direct) > 0 || closedToday.length > 0) {
      rows.push(`| ${displayDay(current)} | ${countPulls(merged)} | ${countCommits(direct)} | ${closed}/${total} | ${formatPct(pct)} |`);
    }
    const directSection = countCommits(direct) === 0 ? '' : `\n\n**Direct commits**\n\n${commitLines(direct)}`;
    dailySections.push(`## ${displayDay(current)}\n\n${pullLines(merged)}${directSection}`);
  }

  return [
    `# Merged PR and commit log up to ${displayDay(day)} (IST)`,
    '',
    'Generated by scripts/status/daily-status.mjs from gh output. Do not edit by hand.',
    '',
    'Total merged PRs per repository:',
    '',
    ...included.map(({ repository, pulls }) => `- ${shortName(repository)}: ${pulls.length}`),
    '',
    `First PR: ${describe(chronological[0])}`,
    '',
    `Last PR: ${describe(chronological.at(-1))}`,
    '',
    '| Repository | Commits on default branch | Via PR | Direct | Merge commits without PR |',
    '| --- | --- | --- | --- | --- |',
    ...reconciliationRows,
    '',
    '| Date | PRs merged | Direct commits | Launch closed/total | % |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    dailySections.join('\n\n'),
    ''
  ].join('\n');
}

// A gh failure throws and ends the process non-zero; it is never turned into "n/a".
function runGhCli(args, input) {
  return execFileSync('gh', args, {
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'inherit']
  });
}

function graphql(runGh, query, variables) {
  const response = JSON.parse(runGh(['api', 'graphql', '--input', '-'], JSON.stringify({ query, variables })));
  if (response.errors) throw new Error(`GitHub GraphQL error: ${response.errors.map((error) => error.message).join('; ')}`);
  return response.data;
}

export function postDailyStatus({ day, today, status, body }, runGh = runGhCli) {
  if (day >= today) throw new Error(`Refusing to post ${day}: that IST day is not finished.`);
  const existing = graphql(runGh, `query($projectId: ID!) {
    node(id: $projectId) { ... on ProjectV2 {
      statusUpdates(first: 100, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { body } }
    } }
  }`, { projectId: PROJECT_ID });
  // The hidden marker makes reruns (manual dispatch after the nightly run) safe.
  if (existing.node.statusUpdates.nodes.some((update) => update.body?.includes(`<!-- eod:${day} -->`))) return 'skipped';
  if (body.length > BODY_LIMIT) throw new Error(`Status body is ${body.length} characters; the limit is ${BODY_LIMIT}.`);
  graphql(runGh, `mutation($input: CreateProjectV2StatusUpdateInput!) {
    createProjectV2StatusUpdate(input: $input) { statusUpdate { id } }
  }`, { input: { projectId: PROJECT_ID, status, startDate: day, targetDate: LAUNCH_DAY, body } });
  return 'posted';
}

function fetchDefaultBranchCommits(repository) {
  const [owner, name] = repository.split('/');
  const commits = [];
  let cursor = null;
  do {
    const response = graphql(runGhCli, `query($owner: String!, $name: String!, $cursor: String) {
      repository(owner: $owner, name: $name) { defaultBranchRef { target { ... on Commit {
        history(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { oid committedDate messageHeadline url parents { totalCount } associatedPullRequests(first: 10) { nodes { merged } } }
        }
      } } } }
    }`, { owner, name, cursor });
    // A missing branch must stop the run: an empty list would publish a false zero.
    const { history } = response.repository.defaultBranchRef.target;
    commits.push(...history.nodes);
    cursor = history.pageInfo.hasNextPage ? history.pageInfo.endCursor : null;
  } while (cursor !== null);
  return commits;
}

function fetchLaunchSnapshot() {
  const pullsByRepository = PULL_REPOSITORIES.map((repository) => ({
    repository,
    pulls: JSON.parse(runGhCli(['pr', 'list', '-R', repository, '--state', 'merged', '--limit', '3000',
      '--json', 'number,title,url,mergedAt,closingIssuesReferences']))
  }));
  const issues = JSON.parse(runGhCli(['issue', 'list', '-R', LAUNCH_REPOSITORY, '--state', 'all', '--label', LAUNCH_LABEL,
    '--limit', '1000', '--json', 'number,title,url,state,stateReason,createdAt,closedAt,milestone']));
  const commitsByRepository = PULL_REPOSITORIES.map((repository) => ({
    repository,
    commits: fetchDefaultBranchCommits(repository)
  }));
  return { issues, pullsByRepository, commitsByRepository };
}

function main() {
  const { values } = parseArgs({
    options: {
      day: { type: 'string' },
      post: { type: 'boolean', default: false },
      history: { type: 'boolean', default: false },
      out: { type: 'string' }
    }
  });
  const today = istDayOf(Date.now());
  const day = values.day ?? shiftDay(today, -1);
  // The round trip rejects impossible dates such as 2026-02-30 that Date.parse would roll over.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)) || shiftDay(day, 0) !== day) {
    throw new Error(`--day must be a real date in YYYY-MM-DD form, got "${day}".`);
  }
  if (values.post && values.history) throw new Error('--post and --history cannot be combined.');
  if (values.out && !values.history) throw new Error('--out is only valid with --history.');

  const launchSnapshot = { day, ...fetchLaunchSnapshot() };
  if (values.history) {
    const log = renderLog(launchSnapshot);
    if (!values.out) return void process.stdout.write(log);
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, log);
    console.log(`pr_log_written day=${day} path=${values.out}`);
    return;
  }

  const status = statusFor(launchSnapshot.issues, day);
  const body = renderDaily(launchSnapshot);
  if (!values.post) return void console.log(`STATUS: ${status}\n${body}`);
  const outcome = postDailyStatus({ day, today, status, body });
  console.log(`daily_status_update day=${day} project=${PROJECT_ID} status=${status} outcome=${outcome}`);
}

if (import.meta.main) main();
