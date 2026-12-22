// The product_terms_read_a / product_terms_read_b gateway tasks: registration in every closed registry, the sealed model input,
// the strict output schema and the row-dropping output validator, and the prompts. Pure: no database, no provider call. Synthetic text only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AI_AUTHORITY_MATRIX } from '../src/contracts/ai-authority.js';
import { DATA_PURPOSE_REGISTRY, purposeEntry } from '../src/contracts/data-purpose-registry.js';
import { TERM_KEYS } from '../src/contracts/policy-terms.js';
import { MODEL_ROUTES } from '../src/integrations/model-routing/index.js';
import { AI_TASKS, GATEWAY_TASKS } from '../src/features/ai-analysis/responsibility-matrix.js';
import {
  GATEWAY_OUTPUT_SCHEMAS, GATEWAY_PAYLOAD_KEYS, GATEWAY_TASK_LIST, PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK, isGatewayTask, unknownOutput,
} from '../src/features/ai-analysis/gateway-contract.js';
import { TASK_OUTPUT_SCHEMAS, validateTaskInput, validateTaskOutput } from '../src/features/ai-analysis/schemas.js';
import { gateText, sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { parseRenderedReference, providerOptionsFor, purposePromptVersion, renderReference, renderSystemPrompt } from '../src/features/ai-analysis/prompt-pack.js';

const TASKS = [PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK];
const gated = text => gateText(text, { knownIdentifiers: [] });
const PAGE_4 = 'Room rent is limited to 1% of the sum insured per day for a single private room.';
const PAGE_5 = 'Free look period:\n  15 days from the date of receipt of the policy.';
const draft = (extra = {}) => ({
  payload: {
    keys: ['limit.room_rent', 'admin.free_look'],
    pages: [{ ref: 'p4', page: 4, text: gated(PAGE_4) }, { ref: 'p5.2', page: 5, text: gated(PAGE_5) }],
    ...extra,
  },
});
const input = () => ({ payload: { keys: ['limit.room_rent', 'admin.free_look'], pages: [{ ref: 'p4', page: 4, text: PAGE_4 }, { ref: 'p5.2', page: 5, text: PAGE_5 }] } });
const row = (extra = {}) => ({
  term_key: 'limit.room_rent', status: 'covered_with_limit', value_kind: 'percent_of_si', value_text: '1% of the sum insured', per: 'day', conditions: [],
  page_ref: 'p4', quote: 'Room rent is limited to 1% of the sum insured per day', ...extra,
});
const output = (terms = [row()]) => ({ status: 'extracted_unverified', terms });

for (const task of TASKS) {
  test(`${task}: known, a gateway task, proposes only, routed like chat`, () => {
    assert.ok(AI_TASKS.includes(task));
    assert.ok(GATEWAY_TASKS.includes(task));
    assert.ok(GATEWAY_TASK_LIST.includes(task));
    assert.equal(isGatewayTask(task), true);
    assert.deepEqual(AI_AUTHORITY_MATRIX.modelTasks[task], { authority: 'propose', workflowTaskKeys: [], pipeline: 'model-gateway', recordsParameterObservations: false });
    assert.deepEqual(MODEL_ROUTES[task], MODEL_ROUTES.chat_answer);
    assert.deepEqual(GATEWAY_PAYLOAD_KEYS[task], ['keys', 'pages']);
    assert.deepEqual(unknownOutput(task), { status: 'unknown', terms: [] });
    assert.deepEqual(providerOptionsFor('gemini', task), {});
  });

  test(`${task}: registers exactly one gated payload slot, classed like the digest's insurer pages`, () => {
    const slots = DATA_PURPOSE_REGISTRY.filter(item => item.field.startsWith(`model:${task}.`)).map(item => item.field);
    assert.deepEqual(slots, [`model:${task}.payload.pages[].text`]);
    const item = purposeEntry(slots[0]);
    assert.deepEqual(item.purposes, ['coverage_reconstruction']);
    assert.deepEqual([...item.recipients].sort(), MODEL_ROUTES[task].map(route => route.provider).sort());
    assert.deepEqual(item.consentScope, purposeEntry('model:policy_digest_build.payload.pages[].text').consentScope);
    assert.equal(item.modelEligible, true);
    assert.equal(item.crossBorder, 'possible');
  });

  test(`${task}: the seal accepts a valid draft and refuses a raw string, an unknown key and a 41st page`, () => {
    assert.doesNotThrow(() => sealModelInput(task, draft()));
    const raw = draft();
    raw.payload.pages[0].text = PAGE_4;
    assert.throws(() => sealModelInput(task, raw));
    assert.throws(() => sealModelInput(task, draft({ household_id: 'h1' })));
    const page = index => ({ ref: `p${index}`, page: index, text: gated(PAGE_4) });
    assert.doesNotThrow(() => sealModelInput(task, draft({ pages: Array.from({ length: 40 }, (_, i) => page(i + 1)) })));
    assert.throws(() => sealModelInput(task, draft({ pages: Array.from({ length: 41 }, (_, i) => page(i + 1)) })));
    assert.throws(() => sealModelInput(task, draft({ keys: ['not.a.term'] })));
  });

  test(`${task}: input validation holds the key and page bounds`, () => {
    assert.doesNotThrow(() => validateTaskInput(task, input()));
    const refused = payload => assert.throws(() => validateTaskInput(task, { payload }), error => error.code === 'invalid_schema');
    refused({ ...input().payload, keys: [] });
    refused({ ...input().payload, keys: ['limit.room_rent', 'limit.room_rent'] });
    refused({ ...input().payload, keys: ['not.a.term'] });
    refused({ ...input().payload, pages: [] });
    refused({ ...input().payload, pages: [{ ref: 'p4', page: 4, text: 'a' }, { ref: 'p4', page: 5, text: 'b' }] });
    refused({ ...input().payload, pages: [{ ref: 'page4', page: 4, text: 'a' }] });
    refused({ ...input().payload, pages: [{ ref: 'p4', page: 0, text: 'a' }] });
    refused({ ...input().payload, pages: [{ ref: 'p4', page: 4, text: 'a'.repeat(16_001) }] });
    refused({ ...input().payload, pages: [{ ref: 'p4', page: 4, text: 'a', extra: 1 }] });
    refused({ ...input().payload, pages: Array.from({ length: 41 }, (_, i) => ({ ref: `p${i + 1}`, page: i + 1, text: 'a' })) });
  });

  test(`${task}: the output schema is the strict closed one, shared by both tasks`, () => {
    const schema = GATEWAY_OUTPUT_SCHEMAS[task];
    assert.equal(TASK_OUTPUT_SCHEMAS[task], schema);
    assert.equal(schema, GATEWAY_OUTPUT_SCHEMAS[TASKS[0]]);
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.properties.status.enum, ['extracted_unverified', 'unknown']);
    assert.equal(schema.properties.terms.maxItems, 40);
    const item = schema.properties.terms.items;
    assert.equal(item.additionalProperties, false);
    assert.deepEqual(item.properties.term_key.enum, TERM_KEYS);
    assert.ok(!item.properties.status.enum.includes('not_stated'));
    assert.ok(!Object.keys(item.properties).some(key => /flag|qualifier/.test(key)));
    assert.deepEqual([item.properties.quote.minLength, item.properties.quote.maxLength], [12, 200]);
  });

  test(`${task}: output validation keeps good rows and drops, with a count, every bad row`, () => {
    const run = terms => validateTaskOutput(task, output(terms), input());
    const kept = run([row(), row({ term_key: 'admin.free_look', status: 'covered', value_kind: 'days', value_text: '15 days', per: null, page_ref: 'p5.2', quote: 'Free look period: 15 days from the date of receipt of the policy.' })]);
    assert.equal(kept.terms.length, 2, 'a quote that differs only in whitespace is kept');
    assert.equal(kept.terms_dropped, 0);
    const bad = [
      row({ quote: 'Room rent is capped at 2% of the sum insured per day' }),
      row({ term_key: 'cover.opd', quote: 'Room rent is limited to 1% of the sum insured per day' }),
      row({ value_text: '2%' }),
      row({ status: 'not_stated' }),
      row({ page_ref: 'p9' }),
      row({ page_ref: 'p5.2' }),
      row({ value_kind: 'none' }),
      row({ value_kind: 'amount', value_text: null }),
      row({ conditions: [{ key: 'zone', text: 'zone 1' }] }),
      row({ extra: 1 }),
      row({ per: 'week' }),
      row({ quote: 'too short' }),
      row({ quote: ' '.repeat(12) }),
      row({ quote: '\n\t'.repeat(6) }),
      row({ quote: `is${' '.repeat(10)}` }),
      row({ conditions: [{ key: 'plan_variant', text: ' ' }] }),
      'junk',
    ];
    const mixed = run([row(), ...bad]);
    assert.equal(mixed.terms.length, 1);
    assert.equal(mixed.terms_dropped, bad.length);
    assert.equal(run([row({ conditions: [{ key: 'plan_variant', text: 'single private room' }], quote: 'limited to 1% of the sum insured per day for a single private room', value_text: '1% of the sum insured' })]).terms.length, 1);
    const over = run(Array.from({ length: 41 }, () => row()));
    assert.equal(over.terms.length, 40);
    assert.equal(over.terms_dropped, 1);
  });

  test(`${task}: structural output failures still fail the call`, () => {
    const refused = (value, code = 'invalid_schema') => assert.throws(() => validateTaskOutput(task, value, input()), error => error.code === code);
    refused({ ...output(), status: 'unknown' }, 'unknown_not_preserved');
    refused({ ...output(), status: 'conflicting' });
    refused({ ...output(), status: 'confirmed' });
    refused({ ...output(), terms: 'not a list' });
    refused({ ...output(), extra: 1 });
    refused({ status: 'extracted_unverified' });
    assert.equal(validateTaskOutput(task, unknownOutput(task), input()).status, 'unknown');
  });

  test(`${task}: the system prompt holds the glossary and no printed policy value, and the reference round-trips`, () => {
    const system = renderSystemPrompt(task, { schema: TASK_OUTPUT_SCHEMAS[task] });
    assert.match(system, /Term keys:/);
    assert.doesNotMatch(system, /Cataract/);
    assert.doesNotMatch(system, /\d{6,}/);
    assert.match(system, /UIN/);
    assert.match(purposePromptVersion(task), new RegExp(`^.+/${task}@grounded-v1$`));
    const parsed = parseRenderedReference(renderReference(task, input().payload));
    assert.equal(parsed.purpose, task);
    assert.deepEqual(parsed.payload, input().payload);
  });
}

test('the two readers differ in their instructions but share one output schema object', () => {
  const a = renderSystemPrompt(PRODUCT_TERMS_READ_A_TASK, { schema: TASK_OUTPUT_SCHEMAS[PRODUCT_TERMS_READ_A_TASK] });
  const b = renderSystemPrompt(PRODUCT_TERMS_READ_B_TASK, { schema: TASK_OUTPUT_SCHEMAS[PRODUCT_TERMS_READ_B_TASK] });
  assert.notEqual(a, b);
  assert.equal(GATEWAY_OUTPUT_SCHEMAS[PRODUCT_TERMS_READ_A_TASK], GATEWAY_OUTPUT_SCHEMAS[PRODUCT_TERMS_READ_B_TASK]);
});
