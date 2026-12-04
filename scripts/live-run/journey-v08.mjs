// One-upload journey against a local or AWS API and an FSS server (scripts/live-run/fss-v08-server.mjs locally). Default product:
// HDFC ERGO my Optima Secure, UIN HDFHLIP26058V082526; other products via --expect-uin with a schedule from
// build-product-schedules.mjs. Uploads ONLY the synthetic schedule: the insurer wording must arrive
// through the FSS handoff pack, which is the path that failed in the closed beta. Prints statuses, timings and counts.
// Writes a local state file (household, holding, session token for the throwaway local DB) to JOURNEY_STATE so the
// eval can run separately. Usage:
//   LIVE_RUN_BOOTSTRAP_TOKEN=... JOURNEY_STATE=<path> node scripts/live-run/journey-v08.mjs [schedule.pdf] [--wait-digest]
//   --wait-digest: after the holding is ready, run digest-wait.mjs (polls policy digest status, up to 600 s; exit 1 on timeout/failed).
//   --no-model: grant no chat model consent and ask no chat question, so no model provider is ever called (deterministic arm,
//               safe on a host where model features are on). OCR still runs.
//   --expect-uin <UIN>: confirm only the candidate for that UIN (candidate uin, or its product name from the product schedule fixture,
//               because the product-candidates route returns no UIN); no match exits 1 before any model consent. The UIN is written to the state file.
//   --no-smoke: skip the 4 HDFC smoke questions at the end (the early sync question before attach still runs unless --no-model).
//   LIVE_RUN_BASE: API base URL (default http://127.0.0.1:8787; the AWS API container listens on http://127.0.0.1:8080).
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PRODUCT_SCHEDULES } from '../fixtures/synthetic-product-schedules.mjs';

const BASE = process.env.LIVE_RUN_BASE ?? 'http://127.0.0.1:8787';
const BOOT = process.env.LIVE_RUN_BOOTSTRAP_TOKEN; if (!BOOT) { console.error('Set LIVE_RUN_BOOTSTRAP_TOKEN.'); process.exit(2); }
const STATE = process.env.JOURNEY_STATE; if (!STATE) { console.error('Set JOURNEY_STATE.'); process.exit(2); }
const waitDigest = process.argv.includes('--wait-digest');
const noModel = process.argv.includes('--no-model');
const DEFAULT_UIN = 'HDFHLIP26058V082526';
const noSmoke = process.argv.includes('--no-smoke');
const uinAt = process.argv.indexOf('--expect-uin');
const expectUin = uinAt >= 0 ? process.argv[uinAt + 1] : undefined;
if (uinAt >= 0 && !/^[A-Z0-9]{10,25}$/.test(expectUin ?? '')) { console.error('--expect-uin needs a UIN, for example SHAHLIP26048V032526.'); process.exit(2); }
// Positional schedule path: the first non-flag argument that is not the value of --expect-uin.
const schedulePath = process.argv.slice(2).find((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--expect-uin') ?? 'synthetic-optima-secure-schedule.pdf';
const stateBase = () => ({ householdId, holdingId, threadId, token, scheduleId, ownerId, uin: expectUin ?? DEFAULT_UIN });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();
const log = (step, ...rest) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${step}`, ...rest);
let token;

async function call(path, { method = 'GET', body, headers = {}, raw } = {}) {
  const res = await fetch(BASE + path, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(raw ? {} : body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
const code = r => r.data?.error?.code ?? r.data?.code ?? '';
function must(r, ok, what) { if (!ok.includes(r.status)) { log(`FAIL ${what}`, r.status, code(r), JSON.stringify(r.data).slice(0, 400)); process.exit(1); } return r.data; }
async function poll(what, fn, done, { every = 2000, max = 300_000 } = {}) {
  const end = Date.now() + max; let last;
  while (Date.now() < end) { last = await fn(); if (done(last)) return last; await sleep(every); }
  log(`TIMEOUT ${what}`, JSON.stringify(last?.data ?? last).slice(0, 400)); process.exit(1);
}
export async function ask(threadId, message) {
  const res = await fetch(`${BASE}/api/v1/chat/threads/${threadId}/turns`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ message }) });
  const text = await res.text();
  const block = text.split('\n\n').find(b => /event: answer/.test(b));
  let a = null; try { a = JSON.parse(/data: (.*)/s.exec(block ?? '')?.[1] ?? 'null'); } catch { a = null; }
  return { status: res.status, answer: a };
}

// 1. household + case
let r = await fetch(BASE + '/api/v1/households', { method: 'POST', headers: { authorization: `Bearer ${BOOT}`, 'content-type': 'application/json' }, body: JSON.stringify({ displayName: 'V08 live run household', owner: { displayName: 'Synthetic Owner' } }) });
const hh = await r.json(); if (r.status !== 201) { log('FAIL household', r.status, JSON.stringify(hh)); process.exit(1); }
token = hh.session.token; const householdId = hh.household.id; const ownerId = hh.owner.id;
log('1 household', r.status);
const kase = must(await call('/api/v1/cases', { method: 'POST', body: { householdId, subjectMemberId: hh.ownerMember.id, triggerType: 'planned_care' } }), [201], 'case');
const caseId = kase.id ?? kase.case?.id;

// 2. consent + ONE upload (schedule)
const grant = must(await call('/api/v1/consents', { method: 'POST', body: { householdId, subjectAdultId: ownerId, purpose: 'document_processing', scopes: [
  { resourceType: 'document', action: 'collect', dataCategory: 'insurance_document' },
  { resourceType: 'case', resourceId: caseId, action: 'read', dataCategory: 'source_pack_metadata', recipient: ownerId }] } }), [201], 'upload consent');
const grantId = grant.id ?? grant.grant?.id;
const bytes = await readFile(schedulePath);
const up = must(await call(`/api/v1/cases/${caseId}/documents`, { method: 'POST', raw: bytes, headers: { 'content-type': 'application/pdf', 'idempotency-key': randomUUID(), 'x-document-kind': 'policy_schedule', 'x-consent-grant-id': grantId, 'x-filename': 'schedule.pdf' } }), [201], 'upload schedule');
const scheduleId = up.document.id; log('2 upload schedule', up.document.status);

// 3. scan
await poll('scan', () => call(`/api/v1/cases/${caseId}/documents`), x => ['accepted', 'active'].includes((x.data?.documents ?? x.data?.data ?? []).find(d => d.id === scheduleId)?.status));
log('3 scan', 'accepted');

// 4. OCR (live Sarvam, schedule only)
const g = must(await call('/api/v1/consents', { method: 'POST', body: { householdId, subjectAdultId: ownerId, grantedToActor: 'sarvam', purpose: 'document_processing', scopes: [{ resourceType: 'document', resourceId: scheduleId, action: 'derive', dataCategory: 'insurance_document', recipient: 'sarvam' }] } }), [201], 'sarvam consent');
const gid = g.id ?? g.grant?.id;
const job = must(await call(`/api/v1/documents/${scheduleId}/ocr-jobs`, { method: 'POST', body: { consentGrantId: gid } }), [202, 200, 201], 'ocr start');
const done = await poll('ocr', () => call(`/api/v1/ocr-jobs/${job.job.id}/refresh`, { method: 'POST', body: { consentGrantId: gid } }), x => ['succeeded', 'failed'].includes(x.data?.job?.status) || x.status >= 400, { every: 4000, max: 600_000 });
log('4 ocr', done.data?.job?.status, code(done), done.data?.job?.failureCode ?? '');
if (done.data?.job?.status !== 'succeeded') process.exit(1);

// 5. holding, candidates, confirm
const holdings = await poll('holdings', () => call(`/api/v1/households/${householdId}/holdings`), x => (x.data?.holdings ?? []).some(h => h.documentId === scheduleId));
const holdingId = holdings.data.holdings.find(h => h.documentId === scheduleId).id;
const cands = await poll('candidates', () => call(`/api/v1/holdings/${holdingId}/product-candidates`), x => x.status === 200 || (x.status >= 400 && x.status !== 503 && x.status !== 409), { every: 3000, max: 180_000 });
log('5 candidates', cands.status, code(cands), JSON.stringify((cands.data?.candidates ?? []).map(c => ({ id: c.candidateId, name: c.productName ?? c.name, source: c.source }))).slice(0, 300));
// Without --expect-uin the top candidate is confirmed (HDFC default). With it, a household whose schedule resolves to another
// product must stop here: an eval scored against the wrong product's golden would be meaningless.
const expectedProduct = expectUin ? PRODUCT_SCHEDULES.find(p => p.uin === expectUin)?.product.toLowerCase() : null;
const matchesExpected = c => (c.uin ? c.uin === expectUin : expectedProduct && String(c.productName ?? c.name ?? '').toLowerCase().includes(expectedProduct));
if (cands.status === 200 && cands.data.candidates?.length) {
  const chosen = expectUin ? cands.data.candidates.find(matchesExpected) : cands.data.candidates[0];
  if (!chosen) { log('FAIL no candidate matches --expect-uin', expectUin, JSON.stringify(cands.data.candidates.map(c => c.productName ?? c.name)).slice(0, 300)); process.exit(1); }
  must(await call(`/api/v1/holdings/${holdingId}/confirm-product`, { method: 'POST', headers: { 'idempotency-key': `confirm-${randomUUID()}` }, body: { candidateId: chosen.candidateId, expectedVersion: cands.data.profileVersion } }), [200], 'confirm product');
  log('5 confirm', 'ok', expectUin ?? '');
} else if (expectUin) { log('FAIL no candidates for --expect-uin', expectUin, cands.status); process.exit(1); }

// 5b. chat model grant (Gemini), so chat turns run the real privacy gate, consent check and model routing. FOR LEGAL REVIEW wording lives in the product.
// Skipped with --no-model: without this grant the consent check refuses every model call.
if (!noModel) must(await call('/api/v1/consents', { method: 'POST', body: { householdId, subjectAdultId: ownerId, grantedToActor: 'gemini', purpose: 'coverage_reconstruction',
  scopes: [{ resourceType: 'household', action: 'derive', dataCategory: 'insurance_question', recipient: 'gemini' }] } }), [201], 'chat model consent');
log('5b chat model consent', noModel ? 'skipped (--no-model)' : 'gemini');

// 6. wait for the insurer tier (wordingState fss). Ask one question while it is still pending: the chat sync point must wait for the pack.
const thread = must(await call('/api/v1/chat/threads', { method: 'POST', body: { household_id: householdId, holding_id: holdingId } }), [201], 'thread');
const threadId = thread.thread.id;
await writeFile(STATE, JSON.stringify(stateBase()), { mode: 0o600 });
const holdingView = async () => {
  const list = await call(`/api/v1/households/${householdId}/holdings`);
  return { status: list.status, data: { holding: (list.data?.holdings ?? []).find(h => h.id === holdingId) } };
};
const first = await holdingView();
log('6 holding first view', first.status, first.data?.holding?.status ?? first.data?.status, first.data?.holding?.summary?.wordingState, first.data?.holding?.summary?.wordingReason ?? '');
if (!noModel && first.data?.holding?.summary?.wordingState !== 'fss') {
  const tq = Date.now(); const early = await ask(threadId, 'How long is the waiting period for pre-existing diseases?');
  log('6 early question (before attach)', early.status, early.answer?.status, String(early.answer?.answer ?? '').slice(0, 200));
}
const tAttach = Date.now();
const attached = await poll('insurer tier', holdingView, x => x.data?.holding?.summary?.wordingState === 'fss', { every: 1000, max: 300_000 });
log('6 insurer tier attached', `after ${((Date.now() - tAttach) / 1000).toFixed(1)}s`, attached.data?.holding?.status ?? attached.data?.status);

// 6b. optional: wait for the policy digest build (spec E step 1).
if (waitDigest) {
  const { spawnSync } = await import('node:child_process');
  const w = spawnSync(process.execPath, [fileURLToPath(new URL('../../../CoverSaath-evaldata/v08/scripts/digest-wait.mjs', import.meta.url))], { stdio: 'inherit', env: { ...process.env, JOURNEY_STATE: STATE } });
  log('6b digest wait', w.status === 0 ? 'ready' : `exit ${w.status}`);
  if (w.status !== 0) process.exit(1);
}

// 7. facts
const facts = await call(`/api/v1/holdings/${holdingId}/facts`);
const fl = facts.data?.facts ?? [];
log('7 facts', facts.status, fl.length, fl.map(f => `${f.factKey ?? f.key}[${f.tier ?? f.source ?? ''}]`).join(' '));

await writeFile(STATE, JSON.stringify(stateBase()), { mode: 0o600 });
for (const q of noModel || noSmoke ? [] : ['How long is the waiting period for pre-existing diseases?', 'What is the room rent limit?', 'What is in the Waiting periods section?', 'Is cataract surgery covered and is there a waiting period?']) {
  const a = await ask(threadId, q);
  log(`8 chat "${q}"`, a.status, a.answer?.status, '→', String(a.answer?.answer ?? '').slice(0, 260).replace(/\s+/g, ' '), '| sources:', (a.answer?.sources ?? []).length);
}
log('done');
