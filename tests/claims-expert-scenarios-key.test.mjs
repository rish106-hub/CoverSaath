// #500: shape and owner-decision checks on the claims-expert answer key (synthetic families). Routes themselves are proven by the #502 engine test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AS_OF, REASON_CODES, SCENARIOS } from './fixtures/claims-expert/scenarios.mjs';
const codes = s => s.expected.reasons.map(r => r.code);
function resolveRef(s, ref) {
  if (/^c\d+\.t\d+$/.test(ref)) return s.covers.some(c => (c.terms ?? []).some(t => t.ref === ref));
  const p = ref.split('.');
  if (p[0] === 'household' && p.length === 2) return Object.hasOwn(s.household, p[1]);
  if (p[0] === 'event' && p.length === 2) return Object.hasOwn(s.event, p[1]);
  if (p[0] === 'covers' && p.length === 3) { const c = s.covers.find(x => x.id === p[1]); return !!c && Object.hasOwn(c, p[2]); }
  if (p[0] === 'members' && (p.length === 3 || p.length === 4)) { const m = s.members.find(x => x.id === p[1]); if (!m || !Object.hasOwn(m, p[2])) return false; return p.length === 3 || m[p[2]][Number(p[3])] !== undefined; }
  return false;
}
test('T1', () => { assert.deepEqual(SCENARIOS.map(s => s.id), Array.from({ length: 12 }, (_, i) => `S${i + 1}`)); assert.equal(AS_OF, '2026-12-07'); });
test('T2', () => { for (const s of SCENARIOS) { assert.ok(s.covers.length >= 2, s.id); assert.ok(new Set(s.covers.map(c => c.insurer)).size >= 2, s.id); } });
test('T3', () => { assert.equal(new Set(REASON_CODES).size, REASON_CODES.length); for (const s of SCENARIOS) for (const c of codes(s)) assert.ok(REASON_CODES.includes(c), `${s.id} ${c}`); });
test('T4', () => { for (const s of SCENARIOS) for (const r of s.expected.reasons) for (const ref of r.refs) assert.ok(resolveRef(s, ref), `${s.id} ${ref}`); });
test('T5', () => { for (const s of SCENARIOS) for (const rt of [s.expected.route, s.expected.runnerUp].filter(Boolean)) { for (const id of rt.coverIds) assert.ok(s.covers.some(c => c.id === id), `${s.id} ${id}`); const n = { cash: 0, ask_first: 0, cover: 1, cover_then_balance: 2 }[rt.kind]; assert.equal(rt.coverIds.length, n, `${s.id} ${rt.kind}`); if (n === 2) assert.notEqual(rt.coverIds[0], rt.coverIds[1]); } });
test('T6', () => { for (const s of SCENARIOS) assert.equal(codes(s).includes('DEFAULT_PRIORITY_MONEY'), s.household.priority === null, s.id); });
test('T7', () => { for (const s of SCENARIOS) { const k = s.expected.route.kind; if (k === 'cash') { assert.ok(s.household.cashComfortInr !== null && s.event.billInr <= s.household.cashComfortInr, s.id); assert.ok(codes(s).includes('UNDER_CASH_COMFORT'), s.id); } else if (k === 'ask_first') { assert.deepEqual(s.expected.askFirst, ['CASH_COMFORT'], s.id); assert.ok(codes(s).includes('NO_CASH_COMFORT_ANSWER'), s.id); } else assert.deepEqual(s.expected.askFirst, [], s.id); } });
test('T8', () => { const j = JSON.stringify(SCENARIOS); assert.doesNotMatch(j, /settlement/i); assert.doesNotMatch(j, /ratio/i); });
test('T9', () => { for (const s of SCENARIOS) if (s.event.emergency === true) { assert.ok(codes(s).includes('EMERGENCY_CASHLESS_FIRST'), s.id); assert.equal(s.covers.find(c => c.id === s.expected.route.coverIds[0]).cashlessHere, true, s.id); } });
test('T10', () => { assert.ok(Object.isFrozen(SCENARIOS)); assert.ok(Object.isFrozen(REASON_CODES)); });
