import { hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createDatabase } from '../backend/database/postgres/db.js';
import { createPostgresPool, postgresPoolOptionsFromEnv } from '../backend/database/postgres/pool.js';
import { JobQueueRepository } from '../backend/repositories/job-queue-repository.js';
import { createJobWorker } from '../backend/services/job-worker.js';
import { createBackendServices } from '../backend/services/index.js';
import { POLICY_FACTS_JOB_KIND } from '../backend/services/policy-facts-service.js';
import { policyFactsEnabled } from '../backend/services/policy-profile-service.js';
import { createPolicyFactsHandler } from '../backend/jobs/policy-facts-handler.js';
import { createHoldingCreateHandler, createHoldingHandlers } from '../backend/jobs/holding-pipeline-handlers.js';
import { holdingsEnabled } from '../backend/services/holdings-flag.js';
import { createDetectInsurerHandler, createReferenceImportHandler } from '../backend/jobs/holding-product-handlers.js';
import { FSS_HANDOFF_JOB_KIND, FSS_PULL_JOB_KIND } from '../backend/services/fss-handoff-service.js';
import { createFssHandoffHandler, createFssPullHandler } from '../backend/jobs/fss-handoff-handler.js';
import { PRODUCT_TERMS_READ_JOB_KIND, productTermsReadEnabled } from '../backend/services/product-terms-read-service.js';
import { createProductTermsReadHandler } from '../backend/jobs/product-terms-read-handler.js';
import { createPosthogClient, createPosthogEraser, handoffEnabled } from '../integrations/index.js';
import { readFssPollConfig } from './config.js';
import { createLogger, serviceEventLevel } from '../shared/logging/logger.js';
import { HOLDING_CREATE_JOB_KIND } from '../contracts/holdings.js';
import { DETECT_INSURER_JOB_KIND, REFERENCE_IMPORT_JOB_KIND } from '../backend/services/holding-product-service.js';

// Worker process entry (plan B4): `npm run worker`. Same image and database as the API, no HTTP listener. It claims jobs from
// the Postgres queue (job_queue, migration 034) and runs the handler registered for the job's kind.
//
// Handlers are registered one kind at a time. Each receives identifiers only, re-checks household ownership and current consent,
// and sends nothing to a provider without the privacy gate (AGENTS.md invariants 1 and 2). Today: policy_facts.extract,
// registered only while POLICY_FACTS_ENABLED is exactly "true"; with nothing registered the worker claims nothing.
export const jobHandlers = Object.freeze({});

/** The handlers for this environment, built on the services of one database. */
export function buildJobHandlers(services, env = process.env) {
  const handlers = {};
  if (policyFactsEnabled(env)) handlers[POLICY_FACTS_JOB_KIND] = createPolicyFactsHandler({ service: services.policyFacts });
  // Holdings pipeline (complete.md 3.2): parse_own_pdf, fetch_reference (queues collate only), collate, memorise (embeds through the memory service). Only while HOLDINGS_ENABLED is exactly "true".
  if (holdingsEnabled(env)) Object.assign(handlers, createHoldingHandlers({ service: services.holdings }));
  // holding.create: retry of holding creation that failed after OCR (bounded, idempotent).
  if (holdingsEnabled(env)) handlers[HOLDING_CREATE_JOB_KIND] = createHoldingCreateHandler({ ensure: services.ensureHoldingForDocument });
  // Holdings (HOLDINGS_ENABLED=true): detection, and the reference import (also needs REFERENCE_DATA_ENABLED=true to do any work).
  if (holdingsEnabled(env)) {
    handlers[DETECT_INSURER_JOB_KIND] = createDetectInsurerHandler({ service: services.holdingProducts });
    handlers[REFERENCE_IMPORT_JOB_KIND] = createReferenceImportHandler({ service: services.holdingProducts, hospitals: services.networkHospitals });
  }
  // holding.fss_handoff: sends the insurer lookup to FSS as a task. Needs REFERENCE_DATA_ENABLED and FSS_HANDOFF_ENABLED.
  // holding.fss_pull: on matched, pulls the UIN pack into the reference cache and queues collate.
  if (holdingsEnabled(env) && handoffEnabled(env)) {
    handlers[FSS_HANDOFF_JOB_KIND] = createFssHandoffHandler({ service: services.fssHandoff });
    handlers[FSS_PULL_JOB_KIND] = createFssPullHandler({ service: services.fssHandoff });
  }
  if (productTermsReadEnabled(env)) handlers[PRODUCT_TERMS_READ_JOB_KIND] = createProductTermsReadHandler({ service: services.productTermsRead });
  return Object.freeze(handlers);
}

function boundedInteger(value, fallback, name, min, max) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`Invalid ${name}.`);
  return parsed;
}

export function readWorkerConfig(env = process.env) {
  const workerId = (env.WORKER_ID || `${hostname()}-${process.pid}`).replace(/[^A-Za-z0-9_.:-]/g, '-').slice(0, 128);
  const leaseMs = boundedInteger(env.WORKER_LEASE_MS, 60_000, 'WORKER_LEASE_MS', 5_000, 3_600_000);
  return Object.freeze({
    workerId,
    leaseMs,
    heartbeatMs: Math.floor(leaseMs / 3),
    pollMs: boundedInteger(env.WORKER_POLL_MS, 2_000, 'WORKER_POLL_MS', 100, 60_000),
    concurrency: boundedInteger(env.WORKER_CONCURRENCY, 1, 'WORKER_CONCURRENCY', 1, 16),
  });
}

/**
 * Analytics outbox drain: every ANALYTICS_DRAIN_MS (default 15 s) sends one batch of allowlisted events through the PostHog adapter.
 * Off unless ANALYTICS_ENABLED is exactly "true", the salt is set and POSTHOG_API_KEY + POSTHOG_HOST are set; otherwise no timer runs and nothing
 * is read. Returns { stop } or null.
 */
export function startAnalyticsDrain({ services, env = process.env, client = createPosthogClient({ env }), log = () => {} } = {}) {
  if (!services.analytics.enabled() || !client) return null;
  const everyMs = boundedInteger(env.ANALYTICS_DRAIN_MS, 15_000, 'ANALYTICS_DRAIN_MS', 1_000, 3_600_000);
  let busy = false;
  let stopped = false;
  let current = null;
  const run = async () => {
    try { const counts = await services.analytics.drain({ client }); if (counts.sent || counts.failed || counts.dropped) log({ type: 'analytics.drained', ...counts }); }
    catch (error) { log({ type: 'analytics.drain_failed', code: typeof error?.code === 'string' ? error.code : 'ANALYTICS_DRAIN_FAILED' }); }
    finally { busy = false; }
  };
  const tick = () => {
    if (stopped) return Promise.resolve();
    if (busy) return current ?? Promise.resolve();
    busy = true;
    current = run().finally(() => { current = null; });
    return current;
  };
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return {
    tick,
    // No new tick after stop; waits for the in-flight tick (at most stopWaitMs) before closing the client.
    async stop({ stopWaitMs = 10_000 } = {}) {
      stopped = true;
      clearInterval(timer);
      if (current) {
        let waitTimer;
        await Promise.race([current, new Promise(resolve => { waitTimer = setTimeout(resolve, stopWaitMs); })]);
        clearTimeout(waitTimer);
      }
      await client.close();
    },
  };
}

export const FSS_POLL_START_DELAY_MS = 60_000;

/**
 * FSS handoff poll: every FSS_POLL_INTERVAL_MS (default 1 h) calls the service's poll(), the fallback for open handoffs that never
 * got a signed notice. Off unless handoffEnabled(env) (FSS_HANDOFF_ENABLED and REFERENCE_DATA_ENABLED are exactly "true"); otherwise no timer
 * runs. One tick at a time; a failed tick is logged with a code and the loop keeps going. Logs counts and codes only: no ids, UINs or names.
 * poll() claims its rows with FOR UPDATE SKIP LOCKED and moves their updated_at to now (FssHandoffRepository.claimForPoll), so two worker processes
 * never poll the same handoff within the hour; no second lease is kept here.
 * Returns { tick, stop } or null.
 */
export function startFssPollScheduler({ service, env = process.env, intervalMs = readFssPollConfig(env).intervalMs, startDelayMs = FSS_POLL_START_DELAY_MS, log = () => {} } = {}) {
  if (!handoffEnabled(env) || !service) return null;
  let busy = false;
  let stopped = false;
  let current = null;
  const run = async () => {
    try {
      const result = await service.poll();
      if (result?.polled) log({ type: 'fss.polled', polled: result.polled });
    } catch (error) {
      log({ type: 'fss.poll_failed', code: typeof error?.code === 'string' ? error.code.slice(0, 60) : 'FSS_POLL_FAILED' });
    } finally { busy = false; }
  };
  const tick = () => {
    if (stopped) return Promise.resolve();
    if (busy) return current ?? Promise.resolve();
    busy = true;
    current = run().finally(() => { current = null; });
    return current;
  };
  const timer = setInterval(() => { tick(); }, intervalMs);
  timer.unref?.();
  // One tick shortly after boot (default 60 s), so a deploy does not wait a whole interval for the first redrive. `startDelayMs: null` turns it off.
  const first = Number.isInteger(startDelayMs) && startDelayMs >= 0 ? setTimeout(() => { tick(); }, startDelayMs) : null;
  first?.unref?.();
  return {
    tick,
    // No new tick after stop; waits for the in-flight poll (at most stopWaitMs) so shutdown does not cut a database write.
    async stop({ stopWaitMs = 10_000 } = {}) {
      stopped = true;
      clearInterval(timer);
      if (first) clearTimeout(first);
      if (current) {
        let waitTimer;
        await Promise.race([current, new Promise(resolve => { waitTimer = setTimeout(resolve, stopWaitMs); })]);
        clearTimeout(waitTimer);
      }
    },
  };
}

/**
 * Routes the services' counted events (FSS handoff, chat; `{ type }` or `{ event }` plus fields) through the logger's allow-list, like the server does:
 * only closed-value and count fields survive, every other key is dropped and counted (droppedFields). Event names lose their dots (the logger's name
 * pattern). fss.handoff_states carries a list, so it is logged one line per state row ({ state, outcome, count }) plus one line with `exhausted`.
 */
export function createServiceEventLogger(logger, extra = {}) {
  return ({ type, event, ...fields }) => {
    const name = String(event ?? type ?? 'service_event').replace(/\./g, '_');
    if (name === 'fss_handoff_states') {
      for (const row of Array.isArray(fields.states) ? fields.states : []) logger.log(serviceEventLevel(name), 'fss_handoff_state', { state: row?.state, outcome: row?.outcome, count: row?.count, ...extra });
      logger.log(serviceEventLevel(name), name, { exhausted: fields.exhausted, ...extra });
      return;
    }
    logger.log(serviceEventLevel(name, fields), name, { ...fields, ...extra });
  };
}

/** Builds and starts a worker on the database from `env`. Returns { worker, stop }. */
export function startWorker({ env = process.env, handlers = null, log = line => console.log(JSON.stringify(line)), logger = null } = {}) {
  const config = readWorkerConfig(env);
  const database = createDatabase(createPostgresPool(postgresPoolOptionsFromEnv(env)));
  // onWarn carries the services' counted events (fss.handoff_states, fss.redriven, fss.poll_row_failed ...) to the log through the logger's field allow-list.
  const services = createBackendServices(database, { env, onWarn: createServiceEventLogger(logger ?? createLogger({ env, service: 'knowvia-worker' }), { workerId: config.workerId }) });
  const registered = handlers ?? buildJobHandlers(services, env);
  const worker = createJobWorker({ queue: new JobQueueRepository(database), handlers: registered, onEvent: event => log({ ...event, workerId: config.workerId }), ...config });
  worker.start();
  const analyticsDrain = startAnalyticsDrain({ services, env, log });
  const analyticsErasureDrain = startAnalyticsErasureDrain({ services, env, log });
  const fssPoll = startFssPollScheduler({ service: services.fssHandoff, env, intervalMs: readFssPollConfig(env).intervalMs, log });
  log({ type: 'worker.started', workerId: config.workerId, kinds: worker.kinds });
  return {
    worker,
    async stop() {
      const drained = await worker.stop();
      await analyticsDrain?.stop();
      await analyticsErasureDrain?.stop();
      await fssPoll?.stop();
      await database.close();
      log({ type: 'worker.stopped', workerId: config.workerId, drained });
      return drained;
    },
  };
}

/**
 * Analytics erasure drain (B23): every ANALYTICS_ERASURE_DRAIN_MS (default 10 min) works one batch of queued provider-side deletions.
 * Runs whether or not ANALYTICS_ENABLED is true, so a withdrawn or erased household is still deleted after collection is switched off.
 * No timer runs unless the eraser is configured (POSTHOG_PERSONAL_API_KEY, POSTHOG_PROJECT_ID, POSTHOG_PRIVATE_API_HOST plus the ingestion
 * settings). Logs counts or a code only. Returns { tick, stop } or null.
 */
export function startAnalyticsErasureDrain({ services, env = process.env, eraser = createPosthogEraser({ env }), log = () => {} } = {}) {
  if (!eraser) return null;
  const everyMs = boundedInteger(env.ANALYTICS_ERASURE_DRAIN_MS, 600_000, 'ANALYTICS_ERASURE_DRAIN_MS', 60_000, 86_400_000);
  let busy = false;
  let stopped = false;
  let current = null;
  const run = async () => {
    try {
      const counts = await services.analytics.drainErasures({ eraser });
      if (counts.identified || counts.requested || counts.retried || counts.gave_up || counts.purged) log({ type: 'analytics.erasure_drained', ...counts });
    } catch (error) {
      log({ type: 'analytics.erasure_drain_failed', code: typeof error?.code === 'string' ? error.code : 'ANALYTICS_ERASURE_DRAIN_FAILED' });
    } finally { busy = false; }
  };
  const tick = () => {
    if (stopped) return Promise.resolve();
    if (busy) return current ?? Promise.resolve();
    busy = true;
    current = run().finally(() => { current = null; });
    return current;
  };
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return {
    tick,
    async stop({ stopWaitMs = 10_000 } = {}) {
      stopped = true;
      clearInterval(timer);
      if (current) {
        let waitTimer;
        await Promise.race([current, new Promise(resolve => { waitTimer = setTimeout(resolve, stopWaitMs); })]);
        clearTimeout(waitTimer);
      }
      await eraser.close?.();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const running = startWorker();
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    process.exitCode = (await running.stop()) ? 0 : 1;
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
