// Public surface of the pure Household Cover Memory composer (ADR 0041). Callers import from here, not from the files behind it.
export { compose, maskPolicyNumber } from './compose.js';
export { findInconsistencies, policyTagsOf, CONSISTENCY_REASONS } from './consistency.js';
export { buildDifferenceTable } from './differences.js';
export { OPD_WELLNESS_PATTERN, isOpdWellnessText } from './benefits-lexicon.js';
export { memoryIntent, selectMemoryLines, MEMORY_SELECT_LIMITS } from './select.js';
