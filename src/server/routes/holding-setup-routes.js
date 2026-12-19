import { readBody } from '../http/request.js';
import { requireOwnedHolding } from './holding-facts-routes.js';

// Setup steps of a holding (chat-quality plan T2.2): the 4-5 button screens after a policy upload. Off unless HOLDINGS_ENABLED is
// exactly "true" (503 HOLDINGS_DISABLED). Owner adult only, with the same 404 HOLDING_NOT_FOUND for a missing holding, another
// household's holding and a non-owner. No model call and no provider call. All wording comes from src/contracts/holding-setup.js and
// the setup service (FOR LEGAL REVIEW); the client renders the step it is given and sends back taps.
//
//   GET  /api/v1/holdings/{id}/setup          200 { version, step, revision, legalReview, prompt, why, items, buttons?, edgeOptions?,
//                                                    householdMembers?, members, summary? }
//   POST /api/v1/holdings/{id}/setup/answers  body { step, answers, inputKind: 'tap' | 'typed' | 'voice', ifMatch, consentGrantId? }
//                                              200 the view of the next step (same shape as GET); `ifMatch` is the `revision` the client
//                                              was shown. Replaying the same answer returns the current step and writes nothing.
//                                              Errors: SETUP_STEP_INVALID 409, SETUP_ANSWER_INVALID 400, SETUP_REVISION_CONFLICT 409.
//   POST /api/v1/holdings/{id}/setup/reopen   body { rowId, ifMatch }: opens the declared-conditions step again for one person who already
//                                              answered it (#504). 200 the view of that step; same errors, plus MEMBER_NOT_FOUND 404.
// `voice` is a label only: audio never reaches this API.

const SETUP = /^\/api\/v1\/holdings\/([^/]+)\/setup$/;
const ANSWERS = /^\/api\/v1\/holdings\/([^/]+)\/setup\/answers$/;
const REOPEN = /^\/api\/v1\/holdings\/([^/]+)\/setup\/reopen$/;

/** Returns a response for a setup route, or null when the path is not one. */
export async function handleHoldingSetupRoute({ req, url, principal, services, requireOwnedDocument, documentUploads }) {
  const view = url.pathname.match(SETUP);
  const answers = url.pathname.match(ANSWERS);
  const reopen = url.pathname.match(REOPEN);
  if (!(view && req.method === 'GET') && !((answers || reopen) && req.method === 'POST')) return null;
  if (!services.holdings.enabled()) throw Object.assign(new Error('Holdings are disabled.'), { code: 'HOLDINGS_DISABLED', statusCode: 503 });
  const holding = await requireOwnedHolding({ services, principal, holdingId: (view ?? answers ?? reopen)[1] });
  const products = {
    holdingProducts: services.holdingProducts,
    loadDocument: () => requireOwnedDocument({ services, documentUploads, principal, documentId: holding.documentId, write: true }),
  };
  if (view) return { status: 200, body: await services.holdingSetup.view({ holding, principal, products }) };
  const body = await readBody(req);
  if (reopen) return { status: 200, body: await services.holdingSetup.reopen({ holding, principal, body }) };
  return { status: 200, body: await services.holdingSetup.answer({ holding, principal, body, products }) };
}
