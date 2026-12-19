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

// Schedules print a declared pre-existing disease as "Pre Existing Disease Loading:<condition>" (the insurer's loading reason), so the
// words before the colon are a label, not a condition. Exclusion is deliberately not here: an exclusion is not a declared condition.
// FOR LEGAL REVIEW: reading insurer loading reasons as the member's declared conditions.
export const PED_PREFIX = /^\s*(?:pre[\s-]?existing\s+(?:disease|illness|condition)s?\s*)?(?:loading|special\s+condition)\s*[:：-]\s*/i;
export const PED_LOADING_LINE = /pre[\s-]?existing\s+(?:disease|illness|condition)s?\s+loading\s*[:：]/i;
// A bare label with no condition after it (the annexure "Health Condition" value, or a misread cell) names nothing.
const GENERIC_PED = new Set(['pre existing disease', 'pre existing diseases', 'pre existing illness', 'pre existing condition', 'ped', 'loading']);

export const stripPedPrefix = text => String(text ?? '').replace(PED_PREFIX, '');
export const isGenericPed = text => GENERIC_PED.has(normalize(text));

export function isNoConditionText(text) {
  return NO_CONDITION.has(normalize(text));
}

// The dispute and chip key of one printed item that maps to `other`: the printed words, so two unknown conditions on one schedule are two
// separate chips and a person can untick one without the other. 40 characters of the normalised words keep the key short and stable.
export function listedItemKey(item) {
  const slug = normalize(item).slice(0, 40).trim();
  return slug ? `other:${slug}` : 'other';
}

// The condition ids one printed item maps to; an item that matches no phrase is `other`. No splitting: the caller owns the item.
export function conditionIdsOf(item) {
  const padded = ` ${normalize(item)} `;
  const matched = LEXICON.filter(([, phrases]) => phrases.some(phrase => padded.includes(` ${phrase} `))).map(([id]) => id);
  return matched.length ? matched : ['other'];
}

// Returns { ids, raw }: ids in first-seen order without repeats, raw = each printed item that named a condition.
export function parseListedConditions(printed) {
  const ids = [];
  const raw = [];
  // Checked before splitting, otherwise "N/A" would split on the slash into two items.
  if (NO_CONDITION.has(normalize(stripPedPrefix(printed)))) return { ids, raw };
  const items = String(printed ?? '').split(/[,;\n]|\s+and\s+|\s*[/&+]\s*/i).map(item => stripPedPrefix(item.trim()).trim());
  for (const item of items) {
    const words = normalize(item);
    if (NO_CONDITION.has(words) || GENERIC_PED.has(words)) continue;
    raw.push(item);
    for (const id of conditionIdsOf(item)) if (!ids.includes(id)) ids.push(id);
  }
  return { ids, raw };
}
