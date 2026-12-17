// Held-out checks for the ask-first case checklist (#694): 42 synthetic phrasings (English, Hinglish, typos, stories, free-text conditions) that were
// written before the checklist was tuned against them. Why it exists: the checklist patterns are closed lists, so only unseen phrasings show whether they
// ask too much (a member already named, urgency already stated), ask too many questions, or mis-link a declared condition. Pure: no database, no model.
// Synthetic data only. A row the code fails is a finding to report, never a row to edit.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RELATION_LABELS } from '../src/contracts/holding-setup.js';
import { buildClarifications, classifyCaseKind } from '../src/features/insurance-rules/case-checklist.js';
import { conditionLinkedToQuestion } from '../src/features/insurance-rules/condition-link.js';

const rows = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/ask-first-heldout-694.json', import.meta.url), 'utf8'));
const MEMBER_HEADER = 'Who is it for';
const URGENCY_HEADER = 'Planned or emergency';

// Same mapping as the service: relation labels only, one entry per label, the "other" relation left out.
const checklistMembersFor = relations => [...new Map(relations.filter(relation => relation !== 'other')
  .map(relation => RELATION_LABELS[relation]).filter(Boolean).map(relationLabel => [relationLabel, { relationLabel }])).values()];

test('held-out set meets its coverage floor', () => {
  assert.ok(rows.length >= 40);
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  const count = style => rows.filter(row => row.style === style).length;
  assert.ok(count('english') >= 10 && count('hinglish') >= 10 && count('typo') >= 6 && count('story') >= 6);
  assert.ok(rows.filter(row => row.style === 'story').every(row => row.message.split(/[.!?]+\s/).filter(Boolean).length >= 3));
  const conditions = new Set(rows.map(row => row.expect.condition).filter(Boolean));
  assert.ok(conditions.size >= 8);
  assert.ok(rows.filter(row => row.expect.linked === false).length >= 2, 'at least two free-text conditions outside the closed families');
  const relations = new Set(rows.flatMap(row => row.members));
  for (const relation of Object.keys(RELATION_LABELS).filter(key => key !== 'other')) assert.ok(relations.has(relation), `relation ${relation} appears`);
  assert.ok(rows.filter(row => row.expect.noUrgencyQuestion && /emergenc|accident|planned|next (?:week|month)|turant/i.test(row.message)).length >= 4);
  assert.ok(rows.filter(row => row.namedMember).length >= 4);
});

for (const row of rows) {
  test(`held-out ${row.id} (${row.style}): ${row.expect.kind}`, () => {
    assert.equal(classifyCaseKind(row.message), row.expect.kind);
    const result = buildClarifications({ message: row.message, members: checklistMembersFor(row.members), known: { member: row.namedMember === true } });
    const questions = result?.questions ?? [];
    assert.ok(questions.length <= row.expect.maxQuestions);
    if (row.expect.noMemberQuestion) assert.equal(questions.some(question => question.header === MEMBER_HEADER), false, 'member already known');
    if (row.expect.noUrgencyQuestion) assert.equal(questions.some(question => question.header === URGENCY_HEADER), false, 'urgency already known or not asked for this kind');
    if (row.expect.condition !== undefined) assert.equal(conditionLinkedToQuestion(row.expect.condition, row.message), row.expect.linked);
  });
}
