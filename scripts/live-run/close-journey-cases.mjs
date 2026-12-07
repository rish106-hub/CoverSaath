// Closes every open case of one synthetic journey household so an e2e round leaves the global active-case count unchanged (#511).
// Why: POST /api/v1/cases counts every case that is not closed or revoked against MAX_ACTIVE_CASES across all households, and each
// G3 round left 21 open synthetic cases behind. Synthetic households only: it reads the household id and session token from the
// journey state file that journey-v08.mjs wrote. A case in `processing` cannot be closed (case-state-machine.js) and is reported.
// Usage:
//   JOURNEY_STATE=<path> [LIVE_RUN_BASE=http://127.0.0.1:8080] node scripts/live-run/close-journey-cases.mjs
// Exit 0 when every closable case is closed (or none was open); 1 when a close failed; 2 on a usage error.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { assertCaseTransition } from '../../src/backend/state/case-state-machine.js';

const OPEN = status => status !== 'closed' && status !== 'revoked';
const closable = status => { try { assertCaseTransition(status, 'closed'); return true; } catch { return false; } };

// call(path, { method, body }) -> { status, data }. Injected so the logic is tested without a server.
export async function closeOpenCases({ householdId, call }) {
  const list = await call(`/api/v1/households/${householdId}/cases?limit=100`);
  if (list.status !== 200) return { closed: [], skipped: [], failed: [{ id: null, status: list.status }] };
  const open = (list.data?.cases ?? []).filter(item => OPEN(item.status));
  const closed = []; const skipped = []; const failed = [];
  for (const item of open) {
    if (!closable(item.status)) { skipped.push({ id: item.id, status: item.status }); continue; }
    const res = await call(`/api/v1/cases/${item.id}/transitions`, { method: 'POST', body: { toStatus: 'closed', expectedRevision: item.updatedAt } });
    (res.status === 200 ? closed : failed).push({ id: item.id, status: res.status });
  }
  return { closed, skipped, failed };
}

async function main() {
  const statePath = process.env.JOURNEY_STATE;
  if (!statePath) { console.error('Set JOURNEY_STATE.'); return 2; }
  const base = process.env.LIVE_RUN_BASE ?? 'http://127.0.0.1:8787';
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  if (!state.householdId || !state.token) { console.error('State file has no householdId or token.'); return 2; }
  const call = async (path, { method = 'GET', body } = {}) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${state.token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await res.json(); } catch { data = null; }
    return { status: res.status, data };
  };
  const result = await closeOpenCases({ householdId: state.householdId, call });
  console.log(`closed ${result.closed.length} skipped ${result.skipped.length} failed ${result.failed.length}${result.skipped.length ? ` (skipped: ${result.skipped.map(s => s.status).join(',')})` : ''}${result.failed.length ? ` (failed http: ${result.failed.map(f => f.status).join(',')})` : ''}`);
  return result.failed.length === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main();
