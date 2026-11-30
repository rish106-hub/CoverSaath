// Policy-members condition lexicon: maps the pre-existing disease text printed beside an insured member to the
// capture-registry CONDITIONS ids (src/contracts/capture-registry.js). Pure; unmatched text becomes `other` and keeps the
// printed words, "None", "Nil" and "-" mean no condition.
// Why it exists: the setup step compares what the schedule lists with what the household declared, so a printed
// "Diabetes Mellitus" must become the same id the household's own answer uses.

const LEXICON = [
  ['diabetes', ['diabetes', 'diabetes mellitus', 'dm', 't2dm', 'type 2 diabetes', 'sugar']],
  ['hypertension', ['hypertension', 'htn', 'high blood pressure', 'high bp', 'bp']],
  ['heart_disease', ['cad', 'coronary', 'cardiac', 'heart']],
  ['thyroid', ['thyroid', 'hypothyroidism', 'hyperthyroidism']],
  ['asthma', ['asthma', 'copd']],
  ['kidney', ['ckd', 'renal', 'kidney']],
  ['cancer_history', ['cancer', 'carcinoma', 'malignancy']],
  ['mental_health', ['depression', 'anxiety', 'bipolar', 'schizophrenia']],
];

const NO_CONDITION = new Set(['', 'none', 'nil', 'no', 'na', 'n a', 'not applicable', 'no ped', 'none declared', 'nil declared']);

const normalize = text => String(text ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

export function isNoConditionText(text) {
  return NO_CONDITION.has(normalize(text));
}

// Returns { ids, raw }: ids in first-seen order without repeats, raw = each printed item that named a condition.
export function parseListedConditions(printed) {
  const ids = [];
  const raw = [];
  // Checked before splitting, otherwise "N/A" would split on the slash into two items.
  if (NO_CONDITION.has(normalize(printed))) return { ids, raw };
  const items = String(printed ?? '').split(/[,;\n]|\s+and\s+|\s*[/&+]\s*/i).map(item => item.trim());
  for (const item of items) {
    const words = normalize(item);
    if (NO_CONDITION.has(words)) continue;
    raw.push(item);
    const padded = ` ${words} `;
    const matched = LEXICON.filter(([, phrases]) => phrases.some(phrase => padded.includes(` ${phrase} `))).map(([id]) => id);
    for (const id of matched.length ? matched : ['other']) if (!ids.includes(id)) ids.push(id);
  }
  return { ids, raw };
}
