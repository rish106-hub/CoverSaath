// Resolves the owner adult id the V08 accuracy eval needs when it creates the model-arm chat grant.
// Why it exists: eval-v08.mjs used to read the id from GET /api/v1/households/{id}, but that route returns
// { household, viewerRole, members } (src/server/routes/v1-backend-routes.js:560-563 ->
// src/backend/services/tenant-access-service.js:126-179) and never exposes an adult id, so the lookup was always
// undefined and the run needed a hand-set EVAL_ADULT_ID. The id is only returned by POST /api/v1/households
// (v1-backend-routes.js:336-352, body.owner.id), which journey-v08.mjs saves as `ownerId` in the journey state file.

export const ADULT_ID_NOT_FOUND = 'eval-v08: adult id not found; set EVAL_ADULT_ID';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

// Order: explicit override, journey state (real source), create-household response shape. Throws instead of returning undefined,
// because an undefined subjectAdultId would only surface later as a confusing 400 from the consent route.
export function resolveAdultId(createHouseholdBody, env = {}, journeyState = null) {
  const adultId = nonEmptyString(env?.EVAL_ADULT_ID)
    ?? nonEmptyString(journeyState?.ownerId)
    ?? nonEmptyString(createHouseholdBody?.owner?.id);
  if (!adultId) throw new Error(ADULT_ID_NOT_FOUND);
  return adultId;
}
