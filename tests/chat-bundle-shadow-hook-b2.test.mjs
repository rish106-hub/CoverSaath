// EB-B2 (#847) bundle shadow hook through the real chat v1 service (offline harness, stub model, no database or network).
// The shadow only logs: the answer is byte-equal with CHAT_BUNDLE_SHADOW_ENABLED on and off, an answered turn emits exactly
// one chat_bundle_shadow event, and a declined turn emits none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';

const ANSWERED = ['What is my sum insured?', 'Is cataract surgery covered?', 'What is the waiting period for pre-existing diseases?'];
const DECLINED = ['Who won the cricket match yesterday?', 'Which insurer is the best?', 'What is my Aadhaar number?'];

async function ask(question, { flag, mode }) {
  const events = [];
  const env = { ...PROFILES['prod-2026-12-07'], ...(flag ? { CHAT_BUNDLE_SHADOW_ENABLED: 'true' } : {}) };
  const chat = createOfflineChat({ mode, taskAware: true, env, onEvent: event => events.push(event) });
  const { answer } = await chat.ask(question);
  return { text: answer?.answer ?? null, shadows: events.filter(event => event?.event === 'chat_bundle_shadow') };
}

for (const mode of ['failure', 'cite']) {
  test(`${mode}: the answer is byte-equal with the bundle shadow on and off`, async () => {
    for (const question of [...ANSWERED, ...DECLINED]) {
      const off = await ask(question, { flag: false, mode });
      const on = await ask(question, { flag: true, mode });
      assert.equal(on.text, off.text, question);
      assert.equal(off.shadows.length, 0, `flag off logs nothing: ${question}`);
    }
  });

  test(`${mode}: one shadow event per answered turn, none on a declined turn`, async () => {
    for (const question of ANSWERED) assert.equal((await ask(question, { flag: true, mode })).shadows.length, 1, question);
    for (const question of DECLINED) assert.equal((await ask(question, { flag: true, mode })).shadows.length, 0, question);
  });
}
