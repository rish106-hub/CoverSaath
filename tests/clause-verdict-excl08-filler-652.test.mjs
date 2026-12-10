// RW2-T2 (#652): casual filler words ("stuff", "bhi", "wala") must not block the deterministic Excl08 (cosmetic or plastic surgery) No when the
// flag option excl08Filler is on, and nothing else may change. Why a separate file: q257r2 and excl9 pin the fail-safe layers; these rows pin only the
// filler list, in both directions (rows that flip to No, rows that must stay as they were). Evidence is the standard Excl08 sentence; synthetic text only,
// except that sentence, which is verbatim public insurer wording (owner OK 2026-12-06).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { clauseVerdict } from '../src/features/insurance-rules/clause-verdict.js';

const EXCL08 = '6.8. Cosmetic or plastic Surgery (Code-Excl08) Expenses for cosmetic or plastic surgery or any treatment to change appearance unless for reconstruction following an Accident, Burn(s) or Cancer or as part of medically necessary treatment to remove a direct and immediate health risk to the insured.';
const line = { text: EXCL08, page: 24, tier: 'ida_wording' };
const lead = got => (got ? got.verdict : null);
const run = (question, message, excl08Filler) => lead(clauseVerdict({ question, message, evidence: [line], context: [line], ...(excl08Filler === undefined ? {} : { excl08Filler }) }));

const SAME = 'same';
const PLASTIC_STUFF = 'plastic surgery or cosmetic stuff covered?';
const HINGLISH = 'cosmetic ya plastic surgery policy me cover hoti hai kya?';
// [question, message, base, on]
const TABLE = [
  ['Is plastic or cosmetic surgery covered?', PLASTIC_STUFF, null, 'not_covered'],
  ['Is plastic surgery or cosmetic surgery covered?', PLASTIC_STUFF, null, 'not_covered'],
  ['Does my policy cover plastic or cosmetic surgery?', PLASTIC_STUFF, null, 'not_covered'],
  ['Are cosmetic procedures or plastic surgery covered?', PLASTIC_STUFF, null, null],
  ['Is plastic surgery or anything cosmetic covered?', PLASTIC_STUFF, null, null],
  ['Are cosmetic items or plastic surgery covered?', PLASTIC_STUFF, null, null],
  ['Is cosmetic or plastic surgery covered in the policy?', HINGLISH, null, 'not_covered'],
  ['Does the policy cover cosmetic or plastic surgery?', HINGLISH, null, 'not_covered'],
  // G3 row: the person's words are the canonical question itself (no filler), so base already gives No.
  ['Is cosmetic or plastic surgery covered?', 'Is cosmetic or plastic surgery covered?', 'not_covered', 'not_covered'],
  ['Is cosmetic surgery covered after an accident?', 'accident ke baad cosmetic stuff cover hota hai kya?', 'covered', 'covered'],
  ['Is cosmetic surgery not covered?', 'cosmetic surgery bhi cover nahi hoti kya?', null, null],
  ['Is nose surgery covered?', 'nose wali cosmetic surgery cover hoti hai kya?', null, null],
  ['Is cosmetic surgery covered for burns?', 'burns ke liye cosmetic stuff covered?', null, null],
  ['Is a cosmetic surgery claim paid?', 'cosmetic surgery ka claim milega?', null, null],
  ['Is cosmetic or plastic surgery covered?', 'कॉस्मेटिक सर्जरी कवर होती है क्या?', null, null],
  ['Is plastic surgery covered under my plan only?', 'plastic surgery only under my plan covered?', null, null],
  ['Is cosmetic dental work covered?', 'dental cosmetic stuff covered?', null, null],
  ['Is cosmetic surgery covered for my mother?', 'mummy ke liye cosmetic surgery cover hoti hai kya?', null, null],
];
for (const [index, [question, message, base, on]] of TABLE.entries()) {
  test(`T2 table row ${index + 1}: "${message}" base=${base} on=${on}`, () => {
    assert.equal(run(question, message, undefined), base, 'flag off (option absent) matches base');
    assert.equal(run(question, message, false), base, 'excl08Filler false matches base');
    assert.equal(run(question, message, true), on, 'excl08Filler true');
  });
}

// Each filler word, alone with the plain ask, flips null to not_covered only with the flag on.
const FILLER = 'stuff things thing etc ya mai hoti hota hote milti milta milega milegi bhi wala wali wale'.split(' ');
for (const word of FILLER) {
  test(`filler word "${word}" flips null to not_covered only with the flag on`, () => {
    const question = 'Is cosmetic or plastic surgery covered?';
    const message = `cosmetic surgery ${word} covered?`;
    assert.equal(run(question, message, false), null);
    assert.equal(run(question, message, true), 'not_covered');
  });
}

// Story rows stay null even with the flag on.
test('story row stays null with the flag on', () => {
  const message = 'My son got burnt last year. cosmetic stuff covered?';
  assert.equal(run('Is cosmetic surgery covered?', message, false), null);
  assert.equal(run('Is cosmetic surgery covered?', message, true), null);
});

// Every row of q257r2 gives an identical result with the flag on. The q257r2 rows are inline in that file, so this copies its source, routes its
// clauseVerdict import through a wrapper that adds excl08Filler: true, and runs the copy in a child process (relative imports rewritten to absolute).
test('every q257r2 row is unchanged with excl08Filler true', () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), 'excl08-filler-'));
  const clauseVerdictUrl = pathToFileURL(join(here, '..', 'src/features/insurance-rules/clause-verdict.js')).href;
  const wrapperPath = join(scratch, 'clause-verdict-with-filler.mjs');
  writeFileSync(wrapperPath, `import * as real from '${clauseVerdictUrl}';\nexport * from '${clauseVerdictUrl}';\nexport const clauseVerdict = args => real.clauseVerdict({ ...args, excl08Filler: true });\n`);
  const source = readFileSync(join(here, 'clause-verdict-q257r2.test.mjs'), 'utf8')
    .replace(/import \{ clauseVerdict \} from '[^']+';/, `import { clauseVerdict } from '${pathToFileURL(wrapperPath).href}';`)
    .replace(/'\.\.\/src\//g, `'${pathToFileURL(join(here, '..', 'src')).href}/`)
    .replace(/join\(dirname\(fileURLToPath\(import\.meta\.url\)\), '\.\.'\)/, JSON.stringify(join(here, '..')))
    .replace(/'\.\/fixtures\//g, `'${pathToFileURL(join(here, 'fixtures')).href}/`);
  assert.match(source, /excl08Filler: true|clause-verdict-with-filler/);
  const copyPath = join(scratch, 'q257r2-with-filler.test.mjs');
  writeFileSync(copyPath, source);
  // NODE_TEST_CONTEXT is dropped so the child runs as its own top-level test run and prints a summary.
  const { NODE_TEST_CONTEXT, ...childEnv } = process.env;
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', copyPath], { encoding: 'utf8', env: childEnv });
  assert.equal(result.status, 0, `${result.error ?? ""}${result.stderr.slice(0, 600)}${result.stdout.split('\n').filter(l => /not ok|# (pass|fail)/.test(l)).join('\n')}`);
  assert.match(result.stdout, /# fail 0/);
  assert.match(result.stdout, /# pass 1[0-9][0-9]/, 'the q257r2 rows actually ran');
});
