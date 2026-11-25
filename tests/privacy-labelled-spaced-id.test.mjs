// Issue #241: a spaced 4-4-4 number after an ID label (UHID, member no, ...) is masked whole. Synthetic digits only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { gateText } from '../src/features/ai-analysis/privacy-evidence-gate.js';

const gate = text => gateText(text, { knownIdentifiers: [] }).text;
const LABELS = ['UHID', 'member no', 'member id', 'customer id', 'policy no'];
const NUMBER = ['2345', '6789', '0123'];
const SHAPES = {
  spaced: NUMBER.join(' '),
  hyphenated: NUMBER.join('-'),
  unicodeHyphen: NUMBER.join('‑'),
  lineBroken: `${NUMBER[0]} ${NUMBER[1]}\n${NUMBER[2]}`,
};

for (const label of LABELS) {
  for (const [shape, value] of Object.entries(SHAPES)) {
    for (const sep of [' ', ': ']) {
      test(`${label} (${shape}, "${sep}") leaves no digit of the number`, () => {
        const out = gate(`Please check ${label}${sep}${value} for me.`);
        for (const group of NUMBER) assert.ok(!out.includes(group), `${group} survived: ${out}`);
        assert.equal(out.replace(/<[A-Z_]+_\d+>/g, '').match(/\d{2,}/g)?.some(d => /^(?:2345|6789|0123|23|34|45|67|78|89|01|12)/.test(d)) ?? false, false, out);
      });
    }
  }
}

test('plain numbers in policy wording stay unchanged', () => {
  for (const text of ['The waiting period is 30 days.', 'Cover after 2 years of continuous renewal.', 'Sum insured is Rs 5,00,000 per year.']) {
    assert.equal(gate(text), text);
  }
});

test('an unlabelled spaced Aadhaar is still masked', () => {
  const out = gate('Aadhaar 2345 6789 0123');
  assert.ok(!/2345|6789|0123/.test(out), out);
});
