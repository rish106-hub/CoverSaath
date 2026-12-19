// Proves the shared project model budget is a per-UTC-day scope (#730): a lifetime scope refused
// real uploads once the cap was used up, so each day gets its own scope name and its own cap.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createSharedProjectBudget } from '../src/features/ai-analysis/live-coverage-runtime.js';

function clockAt(isoDay) {
  const state = { now: new Date(`${isoDay}T10:00:00.000Z`) };
  return { state, clock: () => state.now };
}

function recordingLedger() {
  const calls = { reserve: [], settle: [] };
  let sequence = 0;
  return {
    calls,
    async reserveBudget(request) {
      calls.reserve.push(request);
      sequence += 1;
      return { id: `res-${sequence}`, amountUsd: request.amountUsd };
    },
    async settleBudget(request) { calls.settle.push(request); return true; },
    async budgetSnapshot() { return {}; },
  };
}

test('D1 same day returns the same scope object named project.<day>', async () => {
  const ledger = recordingLedger();
  const { clock } = clockAt('2026-12-19');
  const budget = createSharedProjectBudget({ ledger, clock });
  const first = budget.get(1);
  const second = budget.get(1);
  assert.equal(first, second);
  await first.reserve(0.1, { task: 'profile_extraction' });
  assert.equal(ledger.calls.reserve[0].scope, 'project.2026-12-19');
});

test('D2 a new UTC day reserves under a new scope name', async () => {
  const ledger = recordingLedger();
  const { state, clock } = clockAt('2026-12-19');
  const budget = createSharedProjectBudget({ ledger, clock });
  await budget.get(1).reserve(0.1, {});
  state.now = new Date('2026-12-20T00:00:01.000Z');
  await budget.get(1).reserve(0.1, {});
  assert.deepEqual(ledger.calls.reserve.map(call => call.scope), ['project.2026-12-19', 'project.2026-12-20']);
});

test('D3 in-memory cap resets on the next UTC day', () => {
  const { state, clock } = clockAt('2026-12-19');
  const budget = createSharedProjectBudget({ clock });
  const dayOne = budget.get(0.25);
  assert.ok(dayOne.reserve(0.25, {}));
  assert.equal(dayOne.reserve(0.25, {}), null);
  state.now = new Date('2026-12-20T00:00:01.000Z');
  assert.ok(budget.get(0.25).reserve(0.25, {}));
});

test('D4 a day-1 reservation settled after midnight settles by its own reservation id', async () => {
  const ledger = recordingLedger();
  const { state, clock } = clockAt('2026-12-19');
  const budget = createSharedProjectBudget({ ledger, clock });
  const reservation = await budget.get(1).reserve(0.1, {});
  state.now = new Date('2026-12-20T00:00:01.000Z');
  await budget.get(1).settle(reservation, 0.05);
  assert.deepEqual(ledger.calls.settle, [{ id: reservation.id, actualUsd: 0.05 }]);
});
