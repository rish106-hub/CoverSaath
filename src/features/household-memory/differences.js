// Side-by-side table of the values two or more policies hold for the same key (sum insured, room rent, co-pay, PED wait, renewal date,
// network type). It exists so cross-policy questions are answered by code. It states values only: it never ranks or recommends a policy.
// Pure: no I/O.

import { formatFactValue } from '../insurance-rules/fact-format.js';

// [row label, fact key]; renewal is resolved by the caller (precedence lives in compose.js) and passed in as `renewalOf`.
const SHARED_ROWS = Object.freeze([
  ['Sum insured', 'sum_insured'],
  ['Room rent limit', 'room_rent_limit'],
  ['Co-pay', 'copay_percent'],
  ['PED waiting period', 'waiting_ped'],
  ['Renewal date', null],
  ['Network type', 'network_type'],
]);

const cell = text => String(text).replace(/\|/g, '/').replace(/\s+/g, ' ').trim();

/** holdings: [{tag, facts, renewal}] readable ones only. Returns markdown lines (empty when fewer than two policies). */
export function buildDifferenceTable(entries) {
  if (!Array.isArray(entries) || entries.length < 2) return [];
  const rows = [];
  for (const [label, key] of SHARED_ROWS) {
    const cells = entries.map(entry => {
      if (key === null) return entry.renewal ?? 'not stated';
      const fact = entry.facts.find(candidate => candidate.key === key && candidate.status !== 'unknown');
      return (fact && formatFactValue(fact.valueType, fact.value)) ?? 'not stated';
    });
    if (cells.every(value => value === 'not stated')) continue;
    rows.push(`| ${label} | ${cells.map(cell).join(' | ')} |`);
  }
  if (rows.length === 0) return [];
  return [
    `| Item | ${entries.map(entry => entry.tag).join(' | ')} |`,
    `| --- | ${entries.map(() => '---').join(' | ')} |`,
    ...rows,
  ];
}
