import { readBody } from '../http/request.js';
import { requireOwnedHolding } from './holding-facts-routes.js';
import { HOSPITAL_ID_PATTERN, MAX_HOSPITAL_NAME_CHARS } from '../../backend/services/claim-inputs-service.js';

// Claim questions and cashless answers for a holding (#501 T2): the write paths that feed the claim-route engine. Off unless
// HOLDINGS_ENABLED is exactly "true" (503 HOLDINGS_DISABLED). Owner adult only, with the same 404 HOLDING_NOT_FOUND for a missing
// holding, another household's holding and a non-owner. No model call. Wording comes only from the reviewed claim catalogue in code
// (FOR LEGAL REVIEW), never from a model.
//
//   GET  /api/v1/holdings/{id}/claim-questions   the claim questions not yet answered for this holding, plus their catalogue entries
//   POST /api/v1/holdings/{id}/claim-answers     body { questionId, optionIds, catalogueVersion } -> a sealed user_declaration memory fact
//                                                (scope 'claim') or, for the cover kind and the government-scheme primary flag, a holding
//                                                column; both need a current profile_intake grant (403 CONSENT_REQUIRED), "not sure" stores nothing
//   POST /api/v1/holdings/{id}/cashless-answers  body { hospital: { networkHospitalId?, name? }, cashless: boolean } -> { stored, count }
//                                                stored as one sealed user_declaration memory fact (key claim_cashless_here, scope 'claim');
//                                                needs a current profile_intake grant (403 CONSENT_REQUIRED)

const QUESTIONS = /^\/api\/v1\/holdings\/([^/]+)\/claim-questions$/;
const ANSWERS = /^\/api\/v1\/holdings\/([^/]+)\/claim-answers$/;
const CASHLESS = /^\/api\/v1\/holdings\/([^/]+)\/cashless-answers$/;
const CASHLESS_BODY_KEYS = new Set(['hospital', 'cashless']);
const HOSPITAL_KEYS = new Set(['networkHospitalId', 'name']);

function invalidAnswer(message) {
  return Object.assign(new Error(message), { code: 'QUESTION_ANSWER_INVALID', statusCode: 400 });
}

// Validate the cashless request body at the route boundary so unknown top-level keys (such as consentGrantId), non-object
// hospitals, extra/empty hospital fields, over-long names or malformed network ids are rejected before calling the service.
// Never echo hospital names or values in errors.
function parseCashlessBody(body) {
  if (!Object.keys(body).every(key => CASHLESS_BODY_KEYS.has(key))) throw invalidAnswer('Unexpected field in cashless answer.');
  if (typeof body.cashless !== 'boolean') throw invalidAnswer('cashless must be true or false.');
  const raw = body.hospital;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalidAnswer('hospital must be an object.');
  if (!Object.keys(raw).every(key => HOSPITAL_KEYS.has(key))) throw invalidAnswer('hospital accepts only networkHospitalId and name.');
  if (raw.networkHospitalId !== undefined) {
    if (typeof raw.networkHospitalId !== 'string' || !HOSPITAL_ID_PATTERN.test(raw.networkHospitalId)) {
      throw invalidAnswer('networkHospitalId must be a valid identifier.');
    }
  }
  let trimmedName = '';
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string') throw invalidAnswer('name must be a string.');
    trimmedName = raw.name.trim();
    if (trimmedName.length > MAX_HOSPITAL_NAME_CHARS) throw invalidAnswer(`name must be at most ${MAX_HOSPITAL_NAME_CHARS} characters.`);
  }
  const hospital = {};
  if (raw.networkHospitalId !== undefined) hospital.networkHospitalId = raw.networkHospitalId;
  if (trimmedName !== '') hospital.name = trimmedName;
  if (!hospital.networkHospitalId && !hospital.name) throw invalidAnswer('hospital must include networkHospitalId or name.');
  return { hospital, cashless: body.cashless };
}

/** Returns a response for a claim route, or null when the path is not one. */
export async function handleHoldingClaimRoute({ req, url, principal, services }) {
  const questions = url.pathname.match(QUESTIONS);
  const answers = url.pathname.match(ANSWERS);
  const cashless = url.pathname.match(CASHLESS);
  if (!(questions && req.method === 'GET') && !((answers || cashless) && req.method === 'POST')) return null;
  if (!services.holdings.enabled()) throw Object.assign(new Error('Holdings are disabled.'), { code: 'HOLDINGS_DISABLED', statusCode: 503 });
  const holding = await requireOwnedHolding({ services, principal, holdingId: (questions ?? answers ?? cashless)[1] });
  if (questions) return { status: 200, body: await services.claimQuestions.questions({ holding, adultId: principal.adultId }) };
  const body = await readBody(req);
  if (cashless) {
    const parsed = parseCashlessBody(body);
    return {
      status: 200,
      body: await services.claimInputs.recordCashlessHere({
        householdId: holding.householdId,
        adultId: principal.adultId,
        holdingId: holding.id,
        hospital: parsed.hospital,
        cashless: parsed.cashless,
      }),
    };
  }
  return { status: 200, body: await services.claimQuestions.answer({ holding, adultId: principal.adultId, body }) };
}
