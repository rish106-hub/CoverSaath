// Frozen lexicon that decides which digest lines describe OPD, vaccination or wellness benefits. It exists because the policy digest
// (ADR 0040) has no dedicated group for them: lines in other groups that read like them are also shown in that section.

export const OPD_WELLNESS_PATTERN = /opd|outpatient|vaccin|immunis|health check|wellness|teleconsult|dental|vision/i;

export const isOpdWellnessText = text => typeof text === 'string' && OPD_WELLNESS_PATTERN.test(text);
