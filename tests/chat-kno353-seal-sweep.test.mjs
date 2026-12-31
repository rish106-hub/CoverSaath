// KNO-353: every policy holds its own numbers, every question shape is asked in both policy orders and on every answer path, and no number may leave
// without the name of its policy. It catches a new answer path that skips the rule, which a row per path cannot. Synthetic policies, local stubs only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ENV, POLICIES, ask, askPorts, ended, fact, holdingId, home, run, said } from './helpers/kno353.mjs';

// WHY only some questions for two running policies: the rule holds there when an asked value is missing. Every other turn is held to main by chat-kno353-running.test.mjs.
const RUNS = 3888;
const VALUES = {
  K: { maternity: '11,111', ambulance: '1,511', room: '3,133', cataract: '17', copay: '13', inpatient: '7,177', sum: 511000, ped: 1111, specific: 1717, premium: 9119 },
  M: { maternity: '22,222', ambulance: '2,522', room: '6,266', cataract: '26', copay: '19', inpatient: '8,288', sum: 1022000, ped: 999, specific: 888, premium: 8228 },
  N: { maternity: '33,333', ambulance: '3,533', room: '7,377', cataract: '35', copay: '23', inpatient: '9,399', sum: 733000, ped: 777, specific: 666, premium: 7337 },
};
const wording = (id) => {
  const v = VALUES[id];
  return `Maternity expenses are covered up to Rs ${v.maternity}.\nAmbulance is covered up to Rs ${v.ambulance}.\nRoom rent is limited to Rs ${v.room} per day.\nCataract surgery has a waiting period of ${v.cataract} months.\nA co-payment of ${v.copay}% applies to every claim.\nIn-patient hospitalisation for dengue is covered up to Rs ${v.inpatient}.`;
};
const inr = value => value.toLocaleString('en-IN');
const rupees = text => Number(text.replace(',', ''));
const printed = Object.fromEntries(Object.entries(VALUES).map(([id, v]) => [id, [v.maternity, v.ambulance, v.room, v.inpatient, inr(v.sum), inr(v.premium), String(v.ped), String(v.specific), `${v.copay}%`, `${v.cataract} months`]]));
const holdsValue = (text, value) => new RegExp(`(?<![\\d,])${value}(?!\\d|,\\d)`).test(text);
const showsValueOf = (text, id) => printed[id].some(value => holdsValue(text, value));

const money = (key, amount) => fact(key, { amountMinor: amount * 100 });
const read = id => [money('sum_insured', VALUES[id].sum), money('premium_total', VALUES[id].premium), money('room_rent_limit', rupees(VALUES[id].room)), money('ambulance_limit', rupees(VALUES[id].ambulance)), fact('waiting_ped', { days: VALUES[id].ped })];
const confirmed = id => [fact('sum_insured', { amountMinor: VALUES[id].sum * 100 }, { status: 'user_confirmed', tier: 'user_declaration' }),
  fact('waiting_specific', { days: VALUES[id].specific }, { status: 'reviewed_reference', tier: 'ida_wording' }), fact('copay_percent', { bp: Number(VALUES[id].copay) * 100 }, { status: 'reviewed_reference', tier: 'ida_wording' })];
const over = ended('2025-03-05');
const HOUSEHOLDS = {
  'no values': { K: [over], M: [run] },
  'both read': { K: [over, ...read('K')], M: [run, ...read('M')] },
  'only the ended one read': { K: [over, ...read('K')], M: [run] },
  'only the running one read': { K: [over], M: [run, ...read('M')] },
  'values for a plan': { K: [over, ...confirmed('K')], M: [run, ...confirmed('M')] },
  'two running': { M: [run, ...read('M')], N: [run] },
  three: { K: [over, ...read('K')], M: [run, ...read('M')], N: [run, ...read('N')] },
};

const TOPICS = ['maternity', 'ambulance', 'room rent', 'cataract surgery', 'co-payment', 'dengue hospitalisation', 'diabetes'];
const FRAMES = [topic => `Is ${topic} covered?`, topic => `What is my ${topic} limit?`, topic => `Was ${topic} covered under my old policy?`, topic => `Is ${topic} covered under Karvi Shield Plus?`,
  topic => `Is ${topic} covered under Morvane Health Plus?`, topic => `My father needs ${topic}, will the claim be paid?`];
const QUESTIONS = [...TOPICS.flatMap(topic => FRAMES.map(frame => frame(topic))), 'What is my sum insured?', 'What is my sum insured and is maternity covered?', 'What is the premium of Karvi Shield Plus?',
  'The hospital bill is Rs 18 lakh. What happens above my cover?', 'The hospital bill is Rs 18 lakh. Is the sum insured restored?', 'dono policy ka premium kitna hai?', 'Can I pay my premium in instalments?',
  'What was not covered in my old policy?', 'What are my waiting periods?'];
const MISSING_VALUE = QUESTIONS.filter(question => /sum insured|premium/.test(question));
const PLANNED = ['I am planning knee surgery, how much will I pay?', 'I am planning knee surgery under my old policy, how much will I pay?', 'I am planning knee surgery under Karvi Shield Plus, how much will I pay?'];
const PROCEDURE = { planned_date: '2027-02-01', estimated_cost_inr: 700000 };
const env = { ...ENV, CHAT_CLARIFY_ENABLED: 'true', CHAT_PED_CONTEXT_ENABLED: 'true', CHAT_ADMISSION_FOCUS_ENABLED: 'true', CHAT_ANSWER_BUNDLE_ENABLED: 'true' };

// Wording quotes stand on their own lines under "<Plan>:". Only an unbroken run of quotes counts, so a heading further up names nothing.
function underHeadingOf(lines, index, name) {
  let at = index;
  while (at >= 0 && lines[at].startsWith('"')) at -= 1;
  return at >= 0 && at < index && lines[at].endsWith(':') && lines[at].includes(name);
}

function faultsOf(answer, held) {
  const faults = [];
  const text = answer.answer;
  const lines = text.split('\n');
  const ids = Object.keys(held);
  const inText = ids.filter(id => showsValueOf(text, id));
  for (const id of ids) {
    const name = POLICIES[id].name;
    const namedWhole = text.startsWith(`${name}: `) && inText.length === 1;
    lines.forEach((line, index) => {
      // A number two policies share cannot tell whose it is.
      const shared = ids.some(other => other !== id && printed[other].some(value => holdsValue(line, value) && printed[id].includes(value)));
      if (showsValueOf(line, id) && !line.includes(name) && !namedWhole && !shared && !underHeadingOf(lines, index, name)) faults.push(`value of ${id} without its name: ${line.slice(0, 200)}`);
    });
    if (showsValueOf(answer.card?.headline ?? '', id) && !answer.card.headline.includes(name)) faults.push(`headline without a name: ${answer.card.headline}`);
  }
  const everything = JSON.stringify([text, answer.card?.answer, answer.card?.headline, answer.card?.explanation, answer.computed]);
  if (ids.includes('K') && showsValueOf(everything, 'K') && !text.includes('Karvi Shield Plus has ended')) faults.push(`ended value without the ended line: ${text.slice(0, 200)}`);
  for (const check of answer.computed?.checks ?? []) if (!ids.some(id => check.detail.startsWith(`${POLICIES[id].name}: `))) faults.push(`computed without a name: ${check.detail}`);
  if (ids.includes('K') && lines.some(line => line.includes('Karvi') && /(?:covered from|starts on|ends on) .*20(?:2[7-9]|3\d)/.test(line))) faults.push(`future date from an ended policy: ${text.slice(0, 200)}`);
  return { faults, shows: inText.length > 0 };
}

const citesAFigure = (input, task) => {
  if (task !== 'chat_answer') return {};
  const slot = input.payload.facts.find(item => /\d/.test(String(item.value)));
  return slot ? said(`It says ${String(slot.value).slice(0, 90)}`, [slot.fact_id]) : { status: 'unknown', headline: 'x', answer: 'x', member: null, evidence: [], factsUsed: [] };
};
const offline = mode => (held, question, procedure) => ask({ ...home(held, { mode, taskAware: mode === 'cite', wording, env }), pedFamily: false }, question, procedure);
const ports = own => (held, question) => {
  const ids = Object.keys(held);
  return askPorts({ held, question, env, wording: own ? null : wording, siblings: ids.map(id => `doc_${holdingId(id)}`), clauseTexts: own ? Object.fromEntries(ids.map(id => [`doc_${holdingId(id)}`, wording(id).replaceAll('\n', ' ')])) : {}, reply: citesAFigure });
};
const PATHS = { off: offline('off'), cite: offline('cite'), unknown: offline('unknown'), failure: offline('failure') };
const PORT_PATHS = { 'insurer wording': ports(false), 'own clauses': ports(true) };

test('SEAL sweep', async () => {
  const faults = [];
  let runs = 0;
  let showing = 0;
  const judge = async (label, held, turn) => {
    runs += 1;
    try {
      const { answer } = await turn;
      assert.ok(answer, 'no answer');
      const result = faultsOf(answer, held);
      if (result.shows) showing += 1;
      faults.push(...result.faults.map(fault => `${label} | ${fault}`));
    } catch (error) { faults.push(`${label} | failed: ${error.message}`); }
  };
  for (const [household, listed] of Object.entries(HOUSEHOLDS)) for (const order of ['listed', 'reversed']) {
    const held = order === 'listed' ? listed : Object.fromEntries(Object.entries(listed).reverse());
    const sweep = (questions, paths, procedure) => questions.map(question => Promise.all(Object.entries(paths).map(([path, turn]) => judge(`${household} | ${order} | ${path} | ${question}`, held, turn(held, question, procedure)))));
    const running = household === 'two running';
    await Promise.all([...sweep(running ? MISSING_VALUE : QUESTIONS, { ...PATHS, ...PORT_PATHS }), ...sweep(running ? [] : PLANNED, PATHS, PROCEDURE)]);
  }
  assert.deepEqual(faults.slice(0, 20), [], `${faults.length} faults in ${runs} runs`);
  assert.equal(runs, RUNS);
  // Without this a change that answers nothing would pass.
  assert.ok(showing > 2300, `only ${showing} runs show a value`);
  console.log(`runs ${runs}, showing a value ${showing}`);
});
