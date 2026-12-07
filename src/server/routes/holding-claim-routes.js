import { readBody } from '../http/request.js';
import { requireOwnedHolding } from './holding-facts-routes.js';

// Claim questions for a holding (#501 T2): the write path that feeds the claim-route engine. Off unless HOLDINGS_ENABLED is exactly "true"
// (503 HOLDINGS_DISABLED). Owner adult only, with the same 404 HOLDING_NOT_FOUND for a missing holding, another household's holding and a
// non-owner. No model call. Wording comes only from the reviewed claim catalogue in code (FOR LEGAL REVIEW), never from a model.
//
//   GET  /api/v1/holdings/{id}/claim-questions   the claim questions not yet answered for this holding, plus their catalogue entries
//   POST /api/v1/holdings/{id}/claim-answers     body { questionId, optionIds, catalogueVersion } -> a sealed user_declaration memory fact
//                                                (scope 'claim') or, for the cover kind and the government-scheme primary flag, a holding
//                                                column; both need a current profile_intake grant (403 CONSENT_REQUIRED), "not sure" stores nothing

const QUESTIONS = /^\/api\/v1\/holdings\/([^/]+)\/claim-questions$/;
const ANSWERS = /^\/api\/v1\/holdings\/([^/]+)\/claim-answers$/;

/** Returns a response for a claim route, or null when the path is not one. */
export async function handleHoldingClaimRoute({ req, url, principal, services }) {
  const questions = url.pathname.match(QUESTIONS);
  const answers = url.pathname.match(ANSWERS);
  if (!(questions && req.method === 'GET') && !(answers && req.method === 'POST')) return null;
  if (!services.holdings.enabled()) throw Object.assign(new Error('Holdings are disabled.'), { code: 'HOLDINGS_DISABLED', statusCode: 503 });
  const holding = await requireOwnedHolding({ services, principal, holdingId: (questions ?? answers)[1] });
  if (questions) return { status: 200, body: await services.claimQuestions.questions({ holding, adultId: principal.adultId }) };
  const body = await readBody(req);
  return { status: 200, body: await services.claimQuestions.answer({ holding, adultId: principal.adultId, body }) };
}
