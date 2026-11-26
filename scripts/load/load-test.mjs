#!/usr/bin/env node
// Local load test for the CoverSaath API (issue #205). Why it exists: AGENTS.md says no capacity numbers exist, so Fly sizing needs a
// measurement. This script is closed-loop (each virtual user sends its next request when the previous one finishes), uses Node
// built-ins only (fetch, perf_hooks, child_process for an optional `ps` sample), and refuses any base URL that is not loopback so
// it can never be pointed at Fly, Supabase or any shared host. Synthetic data only.
//
// Usage:
//   LOAD_BOOTSTRAP_TOKEN=<throwaway local token> node scripts/load/load-test.mjs \
//     [--base http://127.0.0.1:8787] [--concurrency 1,10,50] [--duration 30] \
//     [--scenarios health,household_read,chat] [--server-pid <pid>] [--json]
//
//   --base         Server origin. Host must be localhost, 127.0.0.1 or ::1, otherwise exit code 2 before any request.
//   --concurrency  Comma list of virtual-user counts, one run each (default 1,10,50).
//   --duration     Seconds per run (default 30).
//   --scenarios    health            GET /api/v1/health (no auth, no database)
//                  household_read    GET /api/v1/households/{id} with a bearer session (auth + ownership check + reads)
//                  chat              POST /api/v1/chat/threads/{id}/turns, one thread per virtual user. The server must run
//                                    with MEMORY_ENABLED=true and provider features off, so the answer is the deterministic path.
//   --server-pid   Optional PID of the server process: CPU and RSS are sampled once a second with `ps`.
//   --json         Print results as JSON instead of a table.
//
// The bootstrap token comes from the LOAD_BOOTSTRAP_TOKEN environment variable only (never a flag, so it stays out of process lists).
// The script creates its own household through POST /api/v1/households. Exit codes: 0 done, 1 run failure, 2 refused or bad input.

import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const SCENARIO_NAMES = ['health', 'household_read', 'chat'];
const CHAT_QUESTION = 'What is my waiting period?';

export class LoadTestInputError extends Error {}

// Exact host match on the parsed URL: a prefix or substring check would accept http://127.0.0.1.example.com or
// http://127.0.0.1@example.com. Only plain http, because the local dev server has no TLS.
export function assertLoopbackBase(rawBase) {
  let url;
  try { url = new URL(rawBase); } catch { throw new LoadTestInputError(`Refusing: --base is not a valid URL.`); }
  if (url.protocol !== 'http:') throw new LoadTestInputError('Refusing: --base must use http on a loopback host.');
  if (url.username !== '' || url.password !== '') throw new LoadTestInputError('Refusing: --base must not carry credentials.');
  if (!LOOPBACK_HOSTS.has(url.hostname)) throw new LoadTestInputError(`Refusing: host ${url.hostname} is not loopback. This script only runs against a local server.`);
  return url.origin;
}

export function parseArguments(argv) {
  const options = { base: 'http://127.0.0.1:8787', concurrency: [1, 10, 50], duration: 30, scenarios: [...SCENARIO_NAMES], serverPid: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--json') { options.json = true; continue; }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new LoadTestInputError(`${flag} needs a value.`);
    index += 1;
    if (flag === '--base') options.base = value;
    else if (flag === '--concurrency') options.concurrency = value.split(',').map(Number);
    else if (flag === '--duration') options.duration = Number(value);
    else if (flag === '--scenarios') options.scenarios = value.split(',');
    else if (flag === '--server-pid') options.serverPid = Number(value);
    else throw new LoadTestInputError(`Unknown flag ${flag}.`);
  }
  if (!options.concurrency.every(count => Number.isInteger(count) && count >= 1 && count <= 500)) throw new LoadTestInputError('--concurrency must be integers from 1 to 500.');
  if (!Number.isFinite(options.duration) || options.duration < 1 || options.duration > 600) throw new LoadTestInputError('--duration must be 1 to 600 seconds.');
  if (!options.scenarios.every(name => SCENARIO_NAMES.includes(name))) throw new LoadTestInputError(`--scenarios must be from ${SCENARIO_NAMES.join(', ')}.`);
  if (options.serverPid !== null && !Number.isInteger(options.serverPid)) throw new LoadTestInputError('--server-pid must be an integer.');
  options.base = assertLoopbackBase(options.base);
  return options;
}

// Nearest-rank percentile over a sorted array.
export function percentile(sorted, fraction) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))];
}

async function postJson(base, path, body, headers = {}) {
  const response = await fetch(`${base}${path}`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}.`);
  return JSON.parse(text);
}

async function prepareFixture(base, bootstrapToken, userCount) {
  const created = await postJson(base, '/api/v1/households', { displayName: 'Load Test Household', owner: { displayName: 'Load Test Owner' } }, { authorization: `Bearer ${bootstrapToken}` });
  const auth = { authorization: `Bearer ${created.session.token}` };
  const threadIds = [];
  for (let index = 0; index < userCount; index += 1) {
    const { thread } = await postJson(base, '/api/v1/chat/threads', { household_id: created.household.id }, auth);
    threadIds.push(thread.id);
  }
  return { householdId: created.household.id, auth, threadIds };
}

// One request per call. Returns { status, failed } where failed covers transport errors, non-2xx and an SSE error event.
function buildRequests(base, fixture) {
  return {
    health: async () => {
      const response = await fetch(`${base}/api/v1/health`, { redirect: 'error' });
      await response.arrayBuffer();
      return { status: response.status, failed: !response.ok };
    },
    household_read: async () => {
      const response = await fetch(`${base}/api/v1/households/${fixture.householdId}`, { redirect: 'error', headers: fixture.auth });
      await response.arrayBuffer();
      return { status: response.status, failed: !response.ok };
    },
    chat: async userIndex => {
      const response = await fetch(`${base}/api/v1/chat/threads/${fixture.threadIds[userIndex]}/turns`, {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', ...fixture.auth }, body: JSON.stringify({ message: CHAT_QUESTION }),
      });
      const text = await response.text();
      return { status: response.status, failed: !response.ok || text.includes('event: error') };
    },
  };
}

function sampleServer(pid) {
  try {
    const [cpu, rssKb] = execFileSync('ps', ['-o', '%cpu=,rss=', '-p', String(pid)], { encoding: 'utf8' }).trim().split(/\s+/).map(Number);
    return { cpu, rssMb: rssKb / 1024 };
  } catch { return null; }
}

async function runScenario({ name, send, concurrency, durationSeconds, serverPid }) {
  const latenciesMs = [];
  const statusCounts = new Map();
  let failures = 0;
  const cpuSamples = [];
  let peakRssMb = 0;
  const stopAt = performance.now() + durationSeconds * 1000;
  const sampler = serverPid === null ? null : setInterval(() => {
    const sample = sampleServer(serverPid);
    if (sample) { cpuSamples.push(sample.cpu); peakRssMb = Math.max(peakRssMb, sample.rssMb); }
  }, 1000);
  const startedAt = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async (_unused, userIndex) => {
    while (performance.now() < stopAt) {
      const began = performance.now();
      let outcome;
      try { outcome = await send(userIndex); } catch { outcome = { status: 'transport_error', failed: true }; }
      latenciesMs.push(performance.now() - began);
      statusCounts.set(outcome.status, (statusCounts.get(outcome.status) ?? 0) + 1);
      if (outcome.failed) failures += 1;
    }
  }));
  const elapsedSeconds = (performance.now() - startedAt) / 1000;
  if (sampler) clearInterval(sampler);
  latenciesMs.sort((left, right) => left - right);
  const round = value => (value === null ? null : Math.round(value * 100) / 100);
  return {
    scenario: name, concurrency, durationSeconds: round(elapsedSeconds), requests: latenciesMs.length,
    rps: round(latenciesMs.length / elapsedSeconds), errorRate: round(latenciesMs.length === 0 ? 0 : (failures / latenciesMs.length) * 100),
    p50Ms: round(percentile(latenciesMs, 0.5)), p95Ms: round(percentile(latenciesMs, 0.95)), p99Ms: round(percentile(latenciesMs, 0.99)), maxMs: round(latenciesMs.at(-1) ?? null),
    statusCounts: Object.fromEntries(statusCounts),
    serverCpuAvgPercent: cpuSamples.length ? round(cpuSamples.reduce((sum, value) => sum + value, 0) / cpuSamples.length) : null,
    serverCpuPeakPercent: cpuSamples.length ? round(Math.max(...cpuSamples)) : null,
    serverPeakRssMb: peakRssMb ? round(peakRssMb) : null,
  };
}

function printTable(results) {
  console.log('| scenario | concurrency | requests | rps | error % | p50 ms | p95 ms | p99 ms | max ms | statuses | server cpu avg/peak % | server peak rss MB |');
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const row of results) {
    console.log(`| ${row.scenario} | ${row.concurrency} | ${row.requests} | ${row.rps} | ${row.errorRate} | ${row.p50Ms} | ${row.p95Ms} | ${row.p99Ms} | ${row.maxMs} | ${JSON.stringify(row.statusCounts)} | ${row.serverCpuAvgPercent ?? '-'} / ${row.serverCpuPeakPercent ?? '-'} | ${row.serverPeakRssMb ?? '-'} |`);
  }
}

async function main() {
  let options;
  try { options = parseArguments(process.argv.slice(2)); } catch (error) {
    if (error instanceof LoadTestInputError) { console.error(error.message); process.exit(2); }
    throw error;
  }
  const bootstrapToken = process.env.LOAD_BOOTSTRAP_TOKEN;
  if (!bootstrapToken) { console.error('LOAD_BOOTSTRAP_TOKEN is required (the local server bootstrap token).'); process.exit(2); }
  const fixture = await prepareFixture(options.base, bootstrapToken, Math.max(...options.concurrency));
  const requests = buildRequests(options.base, fixture);
  const results = [];
  for (const name of options.scenarios) {
    // Warm-up so connection setup and first-call code paths are not in the numbers.
    // parseArguments already limits names to SCENARIO_NAMES; the own-key check keeps the dispatch closed.
    if (!Object.hasOwn(requests, name)) throw new LoadTestInputError(`Unknown scenario ${name}.`);
    for (let warm = 0; warm < 20; warm += 1) await requests[name](0).catch(() => {});
    for (const concurrency of options.concurrency) {
      results.push(await runScenario({ name, send: requests[name], concurrency, durationSeconds: options.duration, serverPid: options.serverPid }));
    }
  }
  if (options.json) console.log(JSON.stringify({ base: options.base, date: new Date().toISOString(), results }, null, 2));
  else printTable(results);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch(error => { console.error(`load test failed: ${error.message}`); process.exit(1); });
}
