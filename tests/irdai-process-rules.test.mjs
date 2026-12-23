// Proves the IRDAI regulator process rules (EB-A4) are cited, frozen data and that no export yields a Yes/No.
import test from 'node:test';
import assert from 'node:assert/strict';
import { IRDAI_STANDARD_EXCLUSIONS } from '../src/features/policy-record/product-read/irdai-standard-exclusions.js';
import * as processRulesModule from '../src/features/policy-record/product-read/irdai-process-rules.js';

const { IRDAI_HEALTH_MASTER_CIRCULAR, IRDAI_PROCESS_RULES } = processRulesModule;
const LEGAL_REVIEW = 'FOR LEGAL REVIEW';

const EXPECTED_RULES = [
  ['free_look_period', 'free_look', 30, 'days', 'regulator_minimum', 'Chapter I para 5'],
  ['grace_period_monthly', 'grace_period', 15, 'days', 'regulator_minimum', 'Chapter I para 8(a)'],
  ['grace_period_other', 'grace_period', 30, 'days', 'regulator_minimum', 'Chapter I para 8(a)'],
  ['moratorium_period', 'moratorium', 60, 'months', 'regulator_maximum', 'Chapter I para 13'],
  ['cashless_decision_time', 'cashless', 1, 'hours', 'regulator_maximum', 'Chapter I para 15(b)'],
  ['discharge_authorisation_time', 'cashless', 3, 'hours', 'regulator_maximum', 'Chapter I para 16(a)'],
  ['portability_existing_insurer_reply', 'portability', 72, 'hours', 'regulator_maximum', 'Chapter I para 12(b)'],
  ['portability_acquiring_insurer_decision', 'portability', 5, 'days', 'regulator_maximum', 'Chapter I para 12(c)'],
];

function walk(node, visit, path = []) {
  visit(node, path);
  if (node && typeof node === 'object') {
    for (const [key, child] of Object.entries(node)) walk(child, visit, [...path, key]);
  }
}

test('every IRDAI standard exclusion carries the circular id, year and legal-review marker', () => {
  const entries = Object.entries(IRDAI_STANDARD_EXCLUSIONS);
  assert.equal(entries.length, 18);
  for (const [code, entry] of entries) {
    assert.equal(entry.source, 'IRDAI/HLT/REG/CIR/177/09/2019', `source ${code}`);
    assert.equal(entry.year, 2019, `year ${code}`);
    assert.equal(entry.legalReview, LEGAL_REVIEW, `marker ${code}`);
  }
});

test('master circular record is pinned', () => {
  assert.deepEqual({ ...IRDAI_HEALTH_MASTER_CIRCULAR }, {
    id: 'IRDAI/HLT/CIR/PRO/84/5/2024',
    title: 'Master Circular on Health Insurance Business',
    date: '2024-05-29',
    year: 2024,
    documentId: '4942918',
    sha256: 'fdc70264ce307e0c0ead2de442881c907a03a638477c03a7aaf473d3cc139134',
  });
});

test('every process rule is cited and well formed', () => {
  for (const [key, rule] of Object.entries(IRDAI_PROCESS_RULES)) {
    assert.equal(rule.id, key);
    assert.equal(rule.source, IRDAI_HEALTH_MASTER_CIRCULAR.id, `source ${key}`);
    assert.equal(rule.year, 2024, `year ${key}`);
    assert.equal(rule.legalReview, LEGAL_REVIEW, `marker ${key}`);
    assert.match(rule.paragraph, /^Chapter I para \d{1,2}(\([a-z]\))?$/, `paragraph ${key}`);
    assert.ok(Number.isFinite(rule.value) && rule.value > 0, `value ${key}`);
    assert.ok(['days', 'hours', 'months'].includes(rule.unit), `unit ${key}`);
    assert.ok(['regulator_minimum', 'regulator_maximum'].includes(rule.sense), `sense ${key}`);
    assert.equal(typeof rule.note, 'string');
    assert.ok(rule.note.startsWith(LEGAL_REVIEW), `note ${key}`);
    assert.ok(rule.appliesWhen && rule.startsFrom, `applies/starts ${key}`);
  }
});

test('process rule table matches the pinned values and has exactly these ids', () => {
  assert.deepEqual(Object.keys(IRDAI_PROCESS_RULES).sort(), EXPECTED_RULES.map((row) => row[0]).sort());
  for (const [id, topic, value, unit, sense, paragraph] of EXPECTED_RULES) {
    const rule = IRDAI_PROCESS_RULES[id];
    assert.deepEqual([rule.id, rule.topic, rule.value, rule.unit, rule.sense, rule.paragraph],
      [id, topic, value, unit, sense, paragraph], id);
  }
});

test('no export is a function and no export yields a Yes/No', () => {
  assert.deepEqual(Object.keys(processRulesModule).sort(), ['IRDAI_HEALTH_MASTER_CIRCULAR', 'IRDAI_PROCESS_RULES']);
  for (const [name, value] of Object.entries(processRulesModule)) {
    assert.notEqual(typeof value, 'function', name);
    walk(value, (node, path) => {
      assert.notEqual(typeof node, 'boolean', `${name}.${path.join('.')}`);
      assert.notEqual(typeof node, 'function', `${name}.${path.join('.')}`);
      if (typeof node === 'string') assert.ok(!/^(yes|no)$/i.test(node), `${name}.${path.join('.')}`);
      const key = path.at(-1);
      assert.ok(!['verdict', 'covered', 'answer'].includes(key), `${name}.${path.join('.')}`);
    });
  }
});

test('every export and nested object is frozen', () => {
  for (const [name, value] of Object.entries(processRulesModule)) {
    walk(value, (node, path) => {
      if (node && typeof node === 'object') assert.ok(Object.isFrozen(node), `${name}.${path.join('.')}`);
    });
  }
});
