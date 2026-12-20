// CD1 base-vs-branch probe. Usage: node docs/build/evals/CD1-probe.mjs <repo root> > out.jsonl
// Synthetic harness only: no database, no network, no paid call. Run it on base and on the branch and diff the two outputs:
// only the D rows (and the sweep's W4a string) may differ. See docs/build/evals/CD1-own-claim-outcome.md.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const root = process.argv[2];
const load = path => import(pathToFileURL(`${root}/${path}`).href);
const { createOfflineChat } = await load('scripts/lib/chat-quality-harness.mjs');
const { CLAIM_DECISION_ANSWER, isCaseQuestion } = await load('src/features/insurance-rules/chat-intent.js');

const PROD = { CHAT_VERDICT_ENABLED: 'true', CHAT_PED_CONTEXT_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', CHAT_LIMIT_DEPENDS_ENABLED: 'true', CHAT_ADMISSION_FOCUS_ENABLED: 'true', CHAT_CASE_RETRIEVAL_ENABLED: 'true', CHAT_DEPENDS_CONTACT_ENABLED: 'true' };
const DROP_CANONICAL = 'What does my policy say about cashless?';

// A stub agent: the router task returns a canonical that drops the outcome words; the answer task returns a fixed model answer.
const agentWith = (canonical, sent) => settings => ({
  async generate() {
    sent.push(String(settings.instructions));
    if (/canonical_question/.test(String(settings.instructions))) {
      return { output: { status: 'extracted_unverified', intent: 'coverage_question', canonical_question: canonical, sources: ['wording'] }, totalUsage: { inputTokens: 5, outputTokens: 5 } };
    }
    return { output: { status: 'extracted_unverified', headline: 'Model headline.', member: null, evidence: [], answer: 'Model answer.', factsUsed: [] }, totalUsage: { inputTokens: 5, outputTokens: 5 } };
  },
});

const rows = text => text.split('\n').map(line => line.match(/^- ([DK]\d\d) (.+?)(?:\s{3}\(.*\))?$/)).filter(Boolean).map(match => [match[1], match[2].trim()]);
const ROWS = rows(fs.readFileSync(new URL('./CD1-own-claim-outcome.md', import.meta.url), 'utf8'));

for (const [id, question] of ROWS) {
  for (const router of ['off', 'on']) {
    const sent = [];
    const env = { ...PROD, ...(router === 'on' ? { CHAT_ROUTER_ENABLED: 'true' } : {}) };
    const chat = createOfflineChat({ mode: 'cite', env, agent: agentWith(DROP_CANONICAL, sent), sent });
    const { answer, error } = await chat.ask(question);
    const text = String(answer?.answer ?? '');
    console.log(JSON.stringify({
      id, router, question, declined: text === CLAIM_DECISION_ANSWER || text.startsWith(CLAIM_DECISION_ANSWER),
      routerCalls: sent.filter(prompt => /canonical_question/.test(prompt)).length,
      answerCalls: sent.filter(prompt => !/canonical_question/.test(prompt)).length,
      error: error?.code ?? null, text,
    }));
  }
}

// Sweep: every quoted test string that is a case question on this tree.
const files = fs.readdirSync(`${root}/tests`).filter(name => name.endsWith('.mjs')).map(name => `tests/${name}`)
  .concat(fs.readdirSync(`${root}/tests/fixtures/chat-quality`).filter(name => /\.(?:json|mjs)$/.test(name)).map(name => `tests/fixtures/chat-quality/${name}`));
const seen = new Set();
const caseStrings = [];
for (const file of files) {
  const source = fs.readFileSync(`${root}/${file}`, 'utf8');
  for (const match of source.matchAll(/(['"`])((?:(?!\1)[^\\\n]|\\.){8,300})\1/g)) {
    const text = match[2].replace(/\\'/g, "'");
    if (seen.has(text)) continue;
    seen.add(text);
    if (isCaseQuestion(text)) caseStrings.push(text);
  }
}
console.log(JSON.stringify({ sweep: true, strings: seen.size, caseCount: caseStrings.length, caseStrings: caseStrings.sort() }));
