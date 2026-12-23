#!/usr/bin/env node
// Measurement of the comparison card (CARD-D1, issue #814; CARD-R1 for waiting_over): how many synthetic two-policy cases fill a covered_excluded
// or waiting_over cell, and whether any filled cell is wrong. No database, no network, no model. Run: node scripts/eval-compare-card.mjs
//
// Why it exists: the card must never show a cell the engine cannot defend. The expected state of each policy variant is fixed here, independent of the
// mapper: only a user-confirmed schedule row may fill a cell (maternity gives "depends": its waiting period is not read). Any other filled cell is wrong.
// Caveat: the expected states come from the card design, so "0 wrong" is partly circular; the independent check is that no variant other than a
// user-confirmed one produces a yes or no.
//
// CARD-R1 adds two lines. The waiting_over row must stay empty over the original cases (no wait is read there). Over a grid of twelve maternity wait
// variants the expected state is fixed here, independent of the mapper: yes or no only for the four variants whose wait length AND start date are
// confirmed, or reviewed with a page; every other variant is not_read.
//
// Prints exactly six lines: the engine version, the case line, the cell line, "after w3e: pending", the waiting_over line over the original cases
// and the waiting_over wait-grid line. Exit 1 when any cell in any set is wrong.
import { fillQuestionForm } from '../src/features/policy-record/question-form.js';
import { buildPolicyRecord } from '../src/features/policy-record/build-record.js';
import { decide } from '../src/features/policy-record/decide.js';
import { buildCompareCard } from '../src/features/policy-record/compare-card.js';

const TODAY = '2026-12-22';
const SELF_MEMBER = Object.freeze({
  id: 'hm-syn-1', memberId: 'mem-syn-1', state: 'confirmed', source: 'read', relationPrinted: 'self', relationToOwner: 'self', insuredSince: '2020-01-01',
  ageBand: null, listedConditions: { ids: [], raw: [] }, page: 1,
});
const CITATION = Object.freeze({ pageNumber: 4, quote: 'SYN quote text twelve+ chars', documentSha256: 'a'.repeat(64) });
const NO_VALUE = Object.freeze({ kind: 'none', n: null, unit: 'none', per: null });

const QUESTIONS = Object.freeze([
  { name: 'day care', text: 'Is day care covered?', factKey: 'day_care_covered', termKey: 'cover.daycare', value: { value: true }, falseValue: { value: false }, confirmedState: 'yes' },
  { name: 'maternity', text: 'Is maternity covered?', factKey: 'maternity_covered', termKey: 'cover.maternity', value: { value: true }, falseValue: { value: false }, confirmedState: 'depends' },
  { name: 'mental health', text: 'Is mental health covered?', factKey: 'mental_health_covered', termKey: 'cover.mental_illness', value: { value: true }, falseValue: { value: false }, confirmedState: 'yes' },
  { name: 'ambulance', text: 'Is ambulance covered?', factKey: 'ambulance_limit', termKey: 'cover.ambulance', value: { amountMinor: 300000, currency: 'INR' }, falseValue: null, confirmedState: 'yes' },
]);
const VARIANTS = Object.freeze(['conf_true', 'conf_false', 'own_printed', 'none', 'reviewed_term', 'machine_term']);

let serial = 0;
const memoryRow = (factKey, value, tier, status, extra = {}) => ({
  id: `r${String((serial += 1)).padStart(6, '0')}`, factKey, scopeKey: '', tier, status, value, alternatives: [], captureMethod: null, resolvesFactIds: [], ...extra,
});

function inputFor(question, variant, holdingId) {
  let memoryFacts = [];
  let productTerms = null;
  if (variant === 'conf_true') memoryFacts = [memoryRow(question.factKey, question.value, 'user_declaration', 'user_confirmed', { captureMethod: 'reading_confirm' })];
  if (variant === 'conf_false') memoryFacts = [memoryRow(question.factKey, question.falseValue, 'user_declaration', 'user_confirmed', { captureMethod: 'reading_confirm' })];
  if (variant === 'own_printed') memoryFacts = [memoryRow(question.factKey, question.value, 'own_pdf', 'extracted_unverified')];
  if (variant === 'reviewed_term' || variant === 'machine_term') {
    const reviewed = variant === 'reviewed_term';
    productTerms = {
      fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false,
      terms: [{
        termKey: question.termKey, source: reviewed ? 'reviewed' : 'read', trust: reviewed ? 'reviewed' : 'extracted_unverified', plainAnswer: reviewed,
        status: reviewed ? null : 'covered', value: NO_VALUE, conditions: [], exceptions: [], scopeNote: null, citation: CITATION,
      }],
    };
  }
  return { holding: { id: holdingId }, memoryFacts, members: [SELF_MEMBER], productTerms };
}

const expectedState = (question, variant) => (variant === 'conf_true' ? question.confirmedState : 'not_read');

let engineVersion = null;
let cases = 0;
let rowsFilled = 0;
let cellsFilled = 0;
let cellsTotal = 0;
let wrong = 0;
let waitRowsFilled = 0;
let waitCellsFilled = 0;
let waitCellsTotal = 0;
let waitWrong = 0;
for (const question of QUESTIONS) {
  const { form, reason } = fillQuestionForm(question.text);
  if (reason !== null) throw new Error(`question form not filled: ${question.name}`);
  const variants = VARIANTS.filter(variant => !(variant === 'conf_false' && question.falseValue === null));
  for (const first of variants) {
    for (const second of variants) {
      const pair = [['h-syn-a', first], ['h-syn-b', second]];
      const results = pair.map(([holdingId, variant]) => decide(form, buildPolicyRecord(inputFor(question, variant, holdingId)), TODAY));
      const card = buildCompareCard({ form, results, holdingIds: pair.map(([holdingId]) => holdingId) });
      cases += 1;
      if (card === null) { wrong += 2; cellsTotal += 2; continue; }
      engineVersion ??= card.engineVersion;
      const cells = card.rows[0].cells;
      cells.forEach((cell, index) => {
        cellsTotal += 1;
        const variant = pair[index][1];
        if (cell.state !== expectedState(question, variant)) wrong += 1;
        if ((cell.state === 'yes' || cell.state === 'no') && variant !== 'conf_true') wrong += 1;
        if (cell.state !== 'not_read') cellsFilled += 1;
      });
      if (cells.some(cell => cell.state !== 'not_read')) rowsFilled += 1;
      // The original cases carry no wait data, so every waiting_over cell must stay not_read.
      const waitCells = card.rows[1].cells;
      waitCells.forEach(cell => {
        waitCellsTotal += 1;
        if (cell.state !== 'not_read') { waitCellsFilled += 1; waitWrong += 1; }
      });
      if (waitCells.some(cell => cell.state !== 'not_read')) waitRowsFilled += 1;
    }
  }
}

// ---- waiting_over wait grid (CARD-R1, M3) ----
const MATERNITY_FORM = fillQuestionForm('Is maternity covered?').form;
const CONFIRMED_MATERNITY = { value: true };
const reviewedWait = { ...CITATION, pageNumber: 7, quote: 'SYN wait quote of twenty-four' };
const waitTerm = reviewed => ({
  fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false,
  terms: [{
    termKey: 'wait.maternity', source: reviewed ? 'reviewed' : 'read', trust: reviewed ? 'reviewed' : 'extracted_unverified', plainAnswer: reviewed,
    status: reviewed ? null : 'covered_after_wait',
    value: reviewed ? { days: 730 } : { kind: 'days', n: 730, unit: 'days', per: null }, conditions: [], exceptions: [], scopeNote: null, citation: reviewedWait,
  }],
});
const confirmedRow = (factKey, value) => memoryRow(factKey, value, 'user_declaration', 'user_confirmed', { captureMethod: 'reading_confirm' });
const anchorRow = iso => confirmedRow('continuous_coverage_since', { iso });
const withMember = insuredSince => [{ ...SELF_MEMBER, insuredSince }];
// Each variant: the policy facts and its fixed expected waiting_over state (shaped as eval rows R1-01 to R1-12).
const WAIT_VARIANTS = Object.freeze([
  { id: 'R1-01', expected: 'no', build: () => ({ facts: [confirmedRow('waiting_maternity', { days: 730 }), anchorRow('2026-01-01')] }) },
  { id: 'R1-02', expected: 'yes', build: () => ({ facts: [confirmedRow('waiting_maternity', { days: 730 }), anchorRow('2020-01-01')] }) },
  { id: 'R1-03', expected: 'not_read', build: () => ({ facts: [] }) },
  { id: 'R1-04', expected: 'not_read', build: () => ({ facts: [confirmedRow('waiting_maternity', { days: 730 }), anchorRow('2020-01-01')], members: withMember(null) }) },
  { id: 'R1-05', expected: 'not_read', build: () => ({ facts: [confirmedRow('waiting_maternity', { days: 730 })] }) },
  { id: 'R1-06', expected: 'not_read', build: () => ({ facts: [memoryRow('waiting_maternity', { days: 730 }, 'own_pdf', 'extracted_unverified'), anchorRow('2020-01-01')] }) },
  { id: 'R1-07', expected: 'not_read', build: () => ({ facts: [confirmedRow('waiting_maternity', { value: false }), anchorRow('2020-01-01')] }) },
  { id: 'R1-08', expected: 'not_read', build: () => ({ facts: [confirmedRow('waiting_maternity', { days: 0 }), anchorRow('2020-01-01')] }) },
  { id: 'R1-09', expected: 'not_read', build: () => ({ facts: [confirmedRow('waiting_maternity', { days: 730 }), anchorRow('2019-01-01')] }) },
  { id: 'R1-10', expected: 'yes', build: () => ({ facts: [anchorRow('2020-01-01')], productTerms: waitTerm(true) }) },
  { id: 'R1-11', expected: 'no', build: () => ({ facts: [anchorRow('2026-01-01')], productTerms: waitTerm(true) }) },
  { id: 'R1-12', expected: 'not_read', build: () => ({ facts: [anchorRow('2020-01-01')], productTerms: waitTerm(false) }) },
]);
const FILLED_VARIANTS = new Set(['R1-01', 'R1-02', 'R1-10', 'R1-11']);
let gridCases = 0;
let gridRowsFilled = 0;
let gridCellsFilled = 0;
let gridCellsTotal = 0;
let gridWrong = 0;
for (const first of WAIT_VARIANTS) {
  for (const second of WAIT_VARIANTS) {
    const pair = [['h-syn-a', first], ['h-syn-b', second]];
    const results = pair.map(([holdingId, variant]) => {
      const { facts, members, productTerms } = variant.build();
      const memoryFacts = [confirmedRow('maternity_covered', CONFIRMED_MATERNITY), ...facts];
      return decide(MATERNITY_FORM, buildPolicyRecord({ holding: { id: holdingId }, memoryFacts, members: members ?? [SELF_MEMBER], productTerms: productTerms ?? null }), TODAY);
    });
    const card = buildCompareCard({ form: MATERNITY_FORM, results, holdingIds: pair.map(([holdingId]) => holdingId) });
    gridCases += 1;
    if (card === null) { gridWrong += 2; gridCellsTotal += 2; continue; }
    const cells = card.rows[1].cells;
    cells.forEach((cell, index) => {
      gridCellsTotal += 1;
      const variant = pair[index][1];
      if (cell.state !== variant.expected) gridWrong += 1;
      if ((cell.state === 'yes' || cell.state === 'no') && !FILLED_VARIANTS.has(variant.id)) gridWrong += 1;
      if (cell.state !== 'not_read') gridCellsFilled += 1;
    });
    if (cells.some(cell => cell.state !== 'not_read')) gridRowsFilled += 1;
  }
}

console.log(`engine: ${engineVersion}`);
console.log(`of ${cases} synthetic two-policy cases, ${rowsFilled} rows filled, ${wrong} wrong`);
console.log(`cells: ${cellsFilled} of ${cellsTotal} filled`);
console.log('after w3e: pending');
console.log(`waiting_over: of ${cases} cases, ${waitRowsFilled} rows filled, ${waitWrong} wrong; cells ${waitCellsFilled} of ${waitCellsTotal} filled`);
console.log(`waiting_over wait grid: of ${gridCases} cases, ${gridRowsFilled} rows filled, ${gridWrong} wrong; cells ${gridCellsFilled} of ${gridCellsTotal} filled`);
process.exit(wrong > 0 || waitWrong > 0 || gridWrong > 0 ? 1 : 0);
