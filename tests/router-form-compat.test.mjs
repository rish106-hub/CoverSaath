// Tests for the optional router form hint (TPR W6a): readRouteForm reads a form from a router reply, and nothing else about the router changes.
// Why: the form fields are not accepted by the router schema yet (a later slice), so these tests also pin that the schema, the validator, readRoute,
// the fallback reply and the number of provider calls per turn are exactly what they were before.
// Every test title starts with its row id and one space (docs/build/evals/TPR-W6.md). All inputs are invented text.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readRoute, readRouteForm } from '../src/features/insurance-rules/chat-router.js';
import { GATEWAY_OUTPUT_SCHEMAS, ROUTER_FORM_ITEMS, unknownOutput } from '../src/features/ai-analysis/gateway-contract.js';
import { validateTaskOutput } from '../src/features/ai-analysis/schemas.js';
import { createOfflineChat, stubAgent } from '../scripts/lib/chat-quality-harness.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const BASE = { status: 'extracted_unverified', intent: 'waiting_period', canonical_question: 'What is the maternity waiting period?', sources: ['insurer_terms'] };
const FORM = { ask: 'is_covered', term_keys: ['cover.maternity'], item_category: 'maternity', member: 'spouse', holding: 'unspecified', setting: 'unspecified', confidence: 'high' };
const withForm = (changes) => ({ ...BASE, form: { ...FORM, ...changes } });
const sha256 = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('RF1 a reply with no form gives null', () => {
  assert.equal(readRouteForm(BASE), null);
});

test('RF2 a reply with status unknown gives null', () => {
  assert.equal(readRouteForm({ ...BASE, status: 'unknown', form: { ...FORM } }), null);
});

test('RF3 an extra form key gives null', () => {
  assert.equal(readRouteForm(withForm({ extra: 'x' })), null);
});

test('RF4 four term keys give null', () => {
  assert.equal(readRouteForm(withForm({ term_keys: ['cover.maternity', 'limit.room_rent', 'limit.icu', 'cover.ambulance'] })), null);
});

test('RF5 a repeated term key gives null', () => {
  assert.equal(readRouteForm(withForm({ term_keys: ['cover.maternity', 'cover.maternity'] })), null);
});

test('RF6 an unknown term key gives null', () => {
  assert.equal(readRouteForm(withForm({ term_keys: ['cover.everything'] })), null);
});

test('RF7 a member outside the closed list gives null', () => {
  assert.equal(readRouteForm(withForm({ member: 'aunt' })), null);
});

test('RF8 a valid form comes back frozen and equal to the input', () => {
  const hint = readRouteForm({ ...BASE, form: { ...FORM, term_keys: [...FORM.term_keys] } });
  assert.deepStrictEqual(hint, FORM);
  assert.ok(Object.isFrozen(hint));
  assert.ok(Object.isFrozen(hint.term_keys));
});

test('RF9 a form with a throwing getter gives null and does not throw', () => {
  const form = { ...FORM };
  Object.defineProperty(form, 'ask', { enumerable: true, get() { throw new Error('no'); } });
  assert.equal(readRouteForm({ ...BASE, form }), null);
});

test('RF10 a reply that is not an object gives null', () => {
  for (const output of [null, undefined, 42, 'x', [], () => {}]) assert.equal(readRouteForm(output), null, String(output));
});

test('RF11 a form missing one key gives null', () => {
  for (const key of Object.keys(FORM)) {
    const form = { ...FORM };
    delete form[key];
    assert.equal(readRouteForm({ ...BASE, form }), null, `missing ${key}`);
  }
});

test('RF12 an ask outside the closed list gives null', () => {
  assert.equal(readRouteForm(withForm({ ask: 'maybe' })), null);
});

test('RF13 a confidence outside the closed list gives null', () => {
  assert.equal(readRouteForm(withForm({ confidence: 'medium' })), null);
});

test('RF14 a fourth holding gives null', () => {
  assert.equal(readRouteForm(withForm({ holding: 'fourth' })), null);
});

test('RF15 term keys that are not a list of known keys give null', () => {
  for (const termKeys of ['cover.maternity', [1], [null], ['cover.unknown_x']]) assert.equal(readRouteForm(withForm({ term_keys: termKeys })), null, JSON.stringify(termKeys));
});

test('RF16 zero and three term keys are accepted', () => {
  for (const termKeys of [[], ['cover.maternity', 'limit.room_rent', 'limit.icu']]) {
    const hint = readRouteForm(withForm({ term_keys: termKeys }));
    assert.deepStrictEqual(hint, { ...FORM, term_keys: termKeys }, JSON.stringify(termKeys));
    assert.ok(Object.isFrozen(hint) && Object.isFrozen(hint.term_keys));
  }
});

test('RF17 an item, setting or member outside the closed list gives null', () => {
  for (const changes of [{ item_category: 'dental' }, { setting: 'maybe' }, { member: '' }]) assert.equal(readRouteForm(withForm(changes)), null, JSON.stringify(changes));
});

test('RF18 hostile replies give null and do not throw', () => {
  const throwingStatus = { form: { ...FORM } };
  Object.defineProperty(throwingStatus, 'status', { enumerable: true, get() { throw new Error('no'); } });
  const throwingProxy = new Proxy({ ...FORM }, { get() { throw new Error('no'); } });
  for (const output of [throwingStatus, { ...BASE, form: null }, { ...BASE, form: [] }, { ...BASE, form: throwingProxy }]) {
    assert.doesNotThrow(() => readRouteForm(output));
    assert.equal(readRouteForm(output), null);
  }
});

test('RF19 the returned hint is a copy that later input changes never reach', () => {
  const form = { ...FORM, term_keys: ['cover.maternity'] };
  const hint = readRouteForm({ ...BASE, form });
  form.ask = 'how_much';
  form.term_keys.push('limit.icu');
  assert.notEqual(hint, form);
  assert.notEqual(hint.term_keys, form.term_keys);
  assert.deepStrictEqual(hint, FORM);
});

// ---- Compatibility: nothing the router or the validator does has changed ----

test('CP1 the full router output-schema table is byte-identical to the base commit', () => {
  assert.equal(sha256(GATEWAY_OUTPUT_SCHEMAS), 'c4d21ff80603201c3b295a5c78be58b3b78827c5605c777e085084a1bebffac2');
});

test('CP2 the router output schema alone is byte-identical to the base commit', () => {
  assert.equal(sha256(GATEWAY_OUTPUT_SCHEMAS.intent_classify), 'd443126921911a1fcc78041a37981c5d10bde67af012f0543e9fe79f8396cc1b');
});

test('CP3 the router schema has no form property', () => {
  assert.equal('form' in GATEWAY_OUTPUT_SCHEMAS.intent_classify.properties, false);
});

test('CP4 the router form item list is the 13 treatment categories plus other and none', () => {
  assert.deepEqual([...ROUTER_FORM_ITEMS], ['cardiac', 'joint_replacement', 'orthopaedic', 'maternity', 'endocrine', 'cancer', 'renal', 'ophthalmic', 'digestive',
    'infectious_disease', 'dermatology', 'cosmetic', 'neurology', 'other', 'none']);
});

test('CP5 the router output validator still rejects a reply that carries a form', () => {
  const input = { payload: { text: 'What is the maternity waiting period?', intents: ['waiting_period', 'general', 'unknown'] } };
  assert.doesNotThrow(() => validateTaskOutput('intent_classify', { ...BASE }, input));
  assert.throws(() => validateTaskOutput('intent_classify', { ...BASE, form: { ...FORM } }, input), error => error.code === 'invalid_schema');
});

test('CP6 readRoute gives the same value with or without a form', () => {
  assert.deepStrictEqual(readRoute(BASE), readRoute({ ...BASE, form: { ...FORM } }));
});

test('CP7 the router fallback reply has exactly 4 keys', () => {
  assert.equal(Object.keys(unknownOutput('intent_classify')).length, 4);
});

// Counting stand-in for the model: a router call (told apart by the router-only output contract) returns one fixed valid route; every other call is an answer call.
async function askCounted(question) {
  const counts = { router: 0, answer: 0 };
  const events = [];
  const inner = stubAgent('cite', []);
  const agent = settings => {
    const delegate = inner(settings);
    return {
      async generate(args) {
        if (/canonical_question/.test(String(settings.instructions))) {
          counts.router += 1;
          return { output: { ...BASE }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
        }
        counts.answer += 1;
        return delegate.generate(args);
      },
    };
  };
  const chat = createOfflineChat({ mode: 'cite', env: { CHAT_ROUTER_ENABLED: 'true' }, agent, onEvent: event => events.push(event) });
  await chat.ask(question);
  return { counts, routerFailures: events.filter(event => event.event === 'chat_router_failed').length };
}

test('CP8 a Hinglish question makes one router call and one answer call', async () => {
  const { counts, routerFailures } = await askCounted('maternity ka waiting period kitna hai');
  assert.equal(counts.router, 1);
  assert.equal(counts.answer, 1);
  assert.equal(routerFailures, 0);
});

test('CP9 a vague question makes one router call and one answer call', async () => {
  const { counts, routerFailures } = await askCounted('mujhe batao kuch bhi');
  assert.equal(counts.router, 1);
  assert.equal(counts.answer, 1);
  assert.equal(routerFailures, 0);
});

test('CP10 a plain English limit question makes no router call and one answer call', async () => {
  const { counts } = await askCounted('What is the room rent limit?');
  assert.equal(counts.router, 0);
  assert.equal(counts.answer, 1);
});

test('CP11 readRoute is identical to the copy at the eval commit', t => {
  let baseSource;
  try {
    const commit = execFileSync('git', ['log', '-1', '--no-merges', '--format=%H', '--', 'docs/build/evals/TPR-W6.md'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
    if (!commit) throw new Error('eval commit not in history');
    baseSource = execFileSync('git', ['show', `${commit}:src/features/insurance-rules/chat-router.js`], { cwd: REPO_ROOT, encoding: 'utf8' });
  } catch {
    // A shallow checkout has no history to read; the comparison then runs only where git history exists.
    t.skip('git history is not available');
    return;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'router-base-'));
  try {
    const file = join(scratch, 'chat-router-base.mjs');
    // Every relative import of the copy resolves against the router's own folder, not the scratch folder.
    const routerDir = pathToFileURL(resolve(REPO_ROOT, 'src/features/insurance-rules/chat-router.js'));
    writeFileSync(file, baseSource.replace(/from '(\.\.?\/[^']+)'/g, (_, path) => `from '${new URL(path, routerDir).href}'`));
    return import(pathToFileURL(file).href).then(base => {
      const fallback = unknownOutput('intent_classify');
      for (const output of [BASE, { ...BASE, form: { ...FORM } }, fallback]) assert.deepStrictEqual(readRoute(output), base.readRoute(output));
    }).finally(() => rmSync(scratch, { recursive: true, force: true }));
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
});
