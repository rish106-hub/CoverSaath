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
// CARD-R2 adds two lines for the limit_payable row. Over the original cases the only expected fill is a confirmed ambulance limit (a yes); every other
// cell is not_read and a no or depends is wrong. Over a grid of twelve limit inputs (G01 to G12) paired with each other, a cell is yes only when it is
// the confirmed 300000 ambulance limit (G01 or G08 facts) read under the plain "Is ambulance covered?".
//
// CARD-R3 adds two lines for the user_share row. Over the original cases no share fact exists, so every cell must stay not_read. Over a grid of twelve
// share inputs (H01 to H12) paired with each other under "Is ambulance covered?", a cell is yes only for a confirmed co-payment (H01), a confirmed
// deductible (H05) or a reviewed co-payment with a page (H08); never no, never depends.
//
// CARD-R5 adds two lines for the standard-exclusion note. Over the original cases no clause exists, so every covered_excluded note must be null. Over a
// grid of eight clause lists (R5-01 to R5-08) paired with each other under an excl.18 question, a note appears only for the four lists that print a
// usable clause for the asked term (R5-01, R5-05, R5-06, R5-07), with the citation the spec fixes; no note may appear outside covered_excluded.
//
// Prints exactly twelve lines: the engine version, the case line, the cell line, "after w3e: pending", the waiting_over line over the original cases,
// the waiting_over wait-grid line, the limit_payable line over the original cases, the limit_payable limit-grid line, the user_share line over the
// original cases, the user_share share-grid line, the standard_exclusion line over the original cases and the standard_exclusion grid line.
// Exit 1 when any cell or note in any set is wrong.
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
let limitRowsFilled = 0;
let limitCellsFilled = 0;
let limitCellsTotal = 0;
let limitWrong = 0;
let shareRowsFilled = 0;
let shareCellsFilled = 0;
let shareCellsTotal = 0;
let shareWrong = 0;
let noteCount = 0;
let noteWrong = 0;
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
      // limit_payable: yes only for a confirmed ambulance limit; never no, never depends.
      const limitCells = card.rows[2].cells;
      limitCells.forEach((cell, index) => {
        limitCellsTotal += 1;
        const expected = question.name === 'ambulance' && pair[index][1] === 'conf_true' ? 'yes' : 'not_read';
        if (cell.state !== expected) limitWrong += 1;
        if (cell.state !== 'not_read') limitCellsFilled += 1;
      });
      if (limitCells.some(cell => cell.state !== 'not_read')) limitRowsFilled += 1;
      // user_share: no case carries a share fact, so every cell must stay not_read.
      const shareCells = card.rows[3].cells;
      shareCells.forEach(cell => {
        shareCellsTotal += 1;
        if (cell.state !== 'not_read') { shareCellsFilled += 1; shareWrong += 1; }
      });
      if (shareCells.some(cell => cell.state !== 'not_read')) shareRowsFilled += 1;
      // standard_exclusion note: no case prints a standard clause, so every covered_excluded note must be null.
      cells.forEach(cell => {
        if (cell.note !== null) { noteCount += 1; noteWrong += 1; }
      });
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

// ---- limit_payable limit grid (CARD-R2, M2) ----
const AMBULANCE_FORM = fillQuestionForm('Is ambulance covered?').form;
const AMBULANCE_IN_FULL_FORM = fillQuestionForm('Is ambulance covered in full?').form;
const DAY_CARE_FORM = fillQuestionForm('Is day care covered?').form;
const ambulanceTerm = (reviewed, value, citation) => ({
  fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false,
  terms: [{
    termKey: 'cover.ambulance', source: reviewed ? 'reviewed' : 'read', trust: reviewed ? 'reviewed' : 'extracted_unverified', plainAnswer: reviewed,
    status: reviewed ? null : 'covered', value, conditions: [], exceptions: [], scopeNote: null, citation,
  }],
});
const confirmedLimit = amountMinor => confirmedRow('ambulance_limit', { amountMinor, currency: 'INR' });
const LIMIT_INPUTS = Object.freeze([
  { id: 'G01', form: AMBULANCE_FORM, build: () => ({ facts: [confirmedLimit(300000)] }) },
  { id: 'G02', form: AMBULANCE_FORM, build: () => ({ facts: [confirmedLimit(0)] }) },
  { id: 'G03', form: AMBULANCE_FORM, build: () => ({ facts: [memoryRow('ambulance_limit', { amountMinor: 300000, currency: 'INR' }, 'own_pdf', 'extracted_unverified')] }) },
  { id: 'G04', form: AMBULANCE_FORM, build: () => ({ productTerms: ambulanceTerm(true, { amountMinor: 300000 }, CITATION) }) },
  { id: 'G05', form: AMBULANCE_FORM, build: () => ({ productTerms: ambulanceTerm(true, { amountMinor: 300000 }, null) }) },
  { id: 'G06', form: AMBULANCE_FORM, build: () => ({ productTerms: ambulanceTerm(false, { kind: 'amount', n: 300000, unit: 'minor', per: null }, CITATION) }) },
  { id: 'G07', form: AMBULANCE_FORM, build: () => ({ productTerms: ambulanceTerm(true, NO_VALUE, CITATION) }) },
  { id: 'G08', form: AMBULANCE_IN_FULL_FORM, build: () => ({ facts: [confirmedLimit(300000)] }) },
  { id: 'G09', form: DAY_CARE_FORM, build: () => ({ facts: [confirmedRow('day_care_covered', { value: true })] }) },
  { id: 'G10', form: AMBULANCE_FORM, build: () => ({ productTerms: ambulanceTerm(true, { bp: 100 }, CITATION) }) },
  { id: 'G11', form: AMBULANCE_FORM, build: () => ({ facts: [confirmedLimit(300000)], productTerms: ambulanceTerm(true, { amountMinor: 500000 }, CITATION) }) },
  { id: 'G12', form: AMBULANCE_FORM, build: () => ({}) },
]);
let limitGridCases = 0;
let limitGridRowsFilled = 0;
let limitGridCellsFilled = 0;
let limitGridCellsTotal = 0;
let limitGridWrong = 0;
for (const first of LIMIT_INPUTS) {
  for (const second of LIMIT_INPUTS) {
    const pair = [['h-syn-a', first], ['h-syn-b', second]];
    // Facts are keyed by factKey, so the second column's facts are read under the first column's question.
    const results = pair.map(([holdingId, input]) => {
      const { facts, productTerms } = input.build();
      return decide(first.form, buildPolicyRecord({ holding: { id: holdingId }, memoryFacts: facts ?? [], members: [SELF_MEMBER], productTerms: productTerms ?? null }), TODAY);
    });
    const card = buildCompareCard({ form: first.form, results, holdingIds: pair.map(([holdingId]) => holdingId) });
    limitGridCases += 1;
    if (card === null) { limitGridWrong += 2; limitGridCellsTotal += 2; continue; }
    const cells = card.rows[2].cells;
    cells.forEach((cell, index) => {
      limitGridCellsTotal += 1;
      // WHY: keyed on the facts the cell reads under the pair question: G01 and G08 both hold exactly the confirmed 300000 ambulance limit.
      const expected = (pair[index][1].id === 'G01' || pair[index][1].id === 'G08') && first.form === AMBULANCE_FORM ? 'yes' : 'not_read';
      if (cell.state !== expected) limitGridWrong += 1;
      if (cell.state !== 'not_read') limitGridCellsFilled += 1;
    });
    if (cells.some(cell => cell.state !== 'not_read')) limitGridRowsFilled += 1;
  }
}

// ---- user_share share grid (CARD-R3, M2) ----
const copayTerm = (reviewed, value, status = 'covered') => ({
  fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false,
  terms: [{
    termKey: 'share.copay', source: reviewed ? 'reviewed' : 'read', trust: reviewed ? 'reviewed' : 'extracted_unverified', plainAnswer: reviewed,
    status: reviewed ? null : status, value, conditions: [], exceptions: [], scopeNote: null, citation: CITATION,
  }],
});
const withLimit = (...facts) => [confirmedLimit(300000), ...facts];
const SHARE_INPUTS = Object.freeze([
  { id: 'H01', expected: 'yes', build: () => ({ facts: withLimit(confirmedRow('copay_percent', { bp: 2000 })) }) },
  { id: 'H02', expected: 'not_read', build: () => ({ facts: withLimit(confirmedRow('copay_percent', { bp: 0 })) }) },
  { id: 'H03', expected: 'not_read', build: () => ({ facts: withLimit(memoryRow('copay_percent', { bp: 2000 }, 'own_pdf', 'extracted_unverified')) }) },
  { id: 'H04', expected: 'not_read', build: () => ({ facts: withLimit() }) },
  { id: 'H05', expected: 'yes', build: () => ({ facts: withLimit(confirmedRow('deductible', { amountMinor: 2500000 })) }) },
  { id: 'H06', expected: 'not_read', build: () => ({ facts: withLimit(confirmedRow('copay_zone_percent', { bp: 1000 })) }) },
  { id: 'H07', expected: 'not_read', build: () => ({ facts: withLimit(confirmedRow('copay_percent', { bp: 2000 }), memoryRow('deductible', { amountMinor: 100 }, 'own_pdf', 'extracted_unverified')) }) },
  { id: 'H08', expected: 'yes', build: () => ({ facts: withLimit(), productTerms: copayTerm(true, { bp: 2000 }) }) },
  { id: 'H09', expected: 'not_read', build: () => ({ facts: withLimit(), productTerms: copayTerm(false, { kind: 'percent_of_claim', n: 2000, unit: 'bp', per: null }, 'covered_with_limit') }) },
  { id: 'H10', expected: 'not_read', build: () => ({ facts: withLimit(memoryRow('copay_percent', { bp: 2000 }, 'user_declaration', 'conflicting')) }) },
  { id: 'H11', expected: 'not_read', build: () => ({ facts: [] }) },
  { id: 'H12', expected: 'not_read', build: () => ({ facts: withLimit(confirmedRow('copay_percent', { bp: 2000 })), productTerms: copayTerm(true, { bp: 1000 }) }) },
]);
let shareGridCases = 0;
let shareGridRowsFilled = 0;
let shareGridCellsFilled = 0;
let shareGridCellsTotal = 0;
let shareGridWrong = 0;
for (const first of SHARE_INPUTS) {
  for (const second of SHARE_INPUTS) {
    const pair = [['h-syn-a', first], ['h-syn-b', second]];
    const results = pair.map(([holdingId, input]) => {
      const { facts, productTerms } = input.build();
      return decide(AMBULANCE_FORM, buildPolicyRecord({ holding: { id: holdingId }, memoryFacts: facts ?? [], members: [SELF_MEMBER], productTerms: productTerms ?? null }), TODAY);
    });
    const card = buildCompareCard({ form: AMBULANCE_FORM, results, holdingIds: pair.map(([holdingId]) => holdingId) });
    shareGridCases += 1;
    if (card === null) { shareGridWrong += 2; shareGridCellsTotal += 2; continue; }
    const cells = card.rows[3].cells;
    cells.forEach((cell, index) => {
      shareGridCellsTotal += 1;
      if (cell.state !== pair[index][1].expected) shareGridWrong += 1;
      if (cell.state !== 'not_read') shareGridCellsFilled += 1;
    });
    if (cells.some(cell => cell.state !== 'not_read')) shareGridRowsFilled += 1;
  }
}

// ---- standard_exclusion note grid (CARD-R5, M2) ----
const NOTE_FORM = Object.freeze({
  ask: 'is_covered', term_keys: ['excl.18'], item: { category: 'none', text: '' }, member: 'self', holding: 'all', setting: 'unspecified',
  confidence: 'high', signals: { negation: false, full_ask: false, amount_named: false },
});
const NOTE_SHA = 'a'.repeat(64);
const NOTE_QUOTE = 'SYN maternity clause quote';
const clauseOf = (over = {}) => ({ termKey: 'excl.18', code: 'Excl18', documentSha256: NOTE_SHA, pageNumber: 9, quote: NOTE_QUOTE, ...over });
const citationOf = (over = {}) => ({ page: 9, quote: NOTE_QUOTE, quoteOmitted: false, documentSha256: NOTE_SHA, ...over });
const NOTE_INPUTS = Object.freeze([
  { id: 'R5-01', clauses: [clauseOf()], expected: citationOf() },
  { id: 'R5-02', clauses: [], expected: null },
  { id: 'R5-03', clauses: [clauseOf({ termKey: 'excl.05', code: 'Excl05' })], expected: null },
  { id: 'R5-04', clauses: [clauseOf({ pageNumber: 0 })], expected: null },
  { id: 'R5-05', clauses: [clauseOf({ quote: 'x'.repeat(200) })], expected: citationOf({ quote: null, quoteOmitted: true }) },
  { id: 'R5-06', clauses: [clauseOf({ documentSha256: 'xyz' })], expected: citationOf({ documentSha256: null }) },
  { id: 'R5-07', clauses: [clauseOf(), clauseOf({ pageNumber: 11, quote: 'SYN second clause quote' })], expected: citationOf() },
  { id: 'R5-08', clauses: 'x', expected: null },
]);
let noteGridCases = 0;
let noteGridNotes = 0;
let noteGridCells = 0;
let noteGridWrong = 0;
for (const first of NOTE_INPUTS) {
  for (const second of NOTE_INPUTS) {
    const pair = [['h-syn-a', first], ['h-syn-b', second]];
    const results = pair.map(([holdingId, input]) => decide(NOTE_FORM, buildPolicyRecord({
      holding: { id: holdingId }, memoryFacts: [], members: [SELF_MEMBER],
      productTerms: { fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false, terms: [], standardClauses: input.clauses },
    }), TODAY));
    const card = buildCompareCard({ form: NOTE_FORM, results, holdingIds: pair.map(([holdingId]) => holdingId) });
    noteGridCases += 1;
    if (card === null) { noteGridWrong += 2; noteGridCells += 2; continue; }
    card.rows[0].cells.forEach((cell, index) => {
      noteGridCells += 1;
      const expected = pair[index][1].expected;
      if (cell.note !== null) noteGridNotes += 1;
      const right = expected === null ? cell.note === null
        : cell.note !== null && cell.note.kind === 'standard_exclusion' && JSON.stringify(cell.note.citation) === JSON.stringify(expected);
      if (!right) noteGridWrong += 1;
    });
    // A note outside covered_excluded is always wrong.
    card.rows.slice(1).forEach(row => row.cells.forEach(cell => {
      if (cell.note !== null) noteGridWrong += 1;
    }));
  }
}

console.log(`engine: ${engineVersion}`);
console.log(`of ${cases} synthetic two-policy cases, ${rowsFilled} rows filled, ${wrong} wrong`);
console.log(`cells: ${cellsFilled} of ${cellsTotal} filled`);
console.log('after w3e: pending');
console.log(`waiting_over: of ${cases} cases, ${waitRowsFilled} rows filled, ${waitWrong} wrong; cells ${waitCellsFilled} of ${waitCellsTotal} filled`);
console.log(`waiting_over wait grid: of ${gridCases} cases, ${gridRowsFilled} rows filled, ${gridWrong} wrong; cells ${gridCellsFilled} of ${gridCellsTotal} filled`);
console.log(`limit_payable: of ${cases} cases, ${limitRowsFilled} rows filled, ${limitWrong} wrong; cells ${limitCellsFilled} of ${limitCellsTotal} filled`);
console.log(`limit_payable limit grid: of ${limitGridCases} cases, ${limitGridRowsFilled} rows filled, ${limitGridWrong} wrong; cells ${limitGridCellsFilled} of ${limitGridCellsTotal} filled`);
console.log(`user_share: of ${cases} cases, ${shareRowsFilled} rows filled, ${shareWrong} wrong; cells ${shareCellsFilled} of ${shareCellsTotal} filled`);
console.log(`user_share share grid: of ${shareGridCases} cases, ${shareGridRowsFilled} rows filled, ${shareGridWrong} wrong; cells ${shareGridCellsFilled} of ${shareGridCellsTotal} filled`);
console.log(`standard_exclusion note: of ${cases} cases, ${noteCount} notes, ${noteWrong} wrong`);
console.log(`standard_exclusion note grid: of ${noteGridCases} cases, ${noteGridNotes} notes of ${noteGridCells} cells, ${noteGridWrong} wrong`);
process.exit(noteWrong > 0 || noteGridWrong > 0 || wrong > 0 || waitWrong > 0 || gridWrong > 0 || limitWrong > 0 || limitGridWrong > 0 || shareWrong > 0 || shareGridWrong > 0 ? 1 : 0);
