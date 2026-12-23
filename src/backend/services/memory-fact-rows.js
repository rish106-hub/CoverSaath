// Opens the stored value envelope of a household memory fact row before a policy record is built (EB-A5b).
//
// Why it exists: pipeline rows seal an envelope { alternatives, value }, while manual rows seal the bare value. The record builder reads
// row.value as the schedule value itself, so both record loaders open an exact envelope here and leave every other stored shape untouched.

const ENVELOPE_KEYS = ['alternatives', 'value'];

export function openedMemoryFact(row) {
  if (row === null || typeof row !== 'object') return row;
  const stored = row.value;
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return row;
  const keys = Object.keys(stored).sort();
  // Exact key match only: a bare enum value such as { value: 'monthly' } or a { text } answer must never be opened.
  if (keys.length !== ENVELOPE_KEYS.length || keys.some((key, index) => key !== ENVELOPE_KEYS[index])) return row;
  if (!Array.isArray(stored.alternatives)) return row;
  return { ...row, value: stored.value, alternatives: stored.alternatives };
}
