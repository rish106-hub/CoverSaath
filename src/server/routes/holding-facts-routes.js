import { readBody } from '../http/request.js';
import { getPolicyFactKey } from '../../contracts/policy-facts.js';

// Holding facts and conflicts routes (complete.md 3.2 steps 4-5). Off unless HOLDINGS_ENABLED is exactly "true" (503 HOLDINGS_DISABLED). Owner adult only:
// a missing holding, another household's holding and a household member who is not the owner all answer the same 404
// HOLDING_NOT_FOUND. Values are opened only for the owning household's own response. No UIN, cache key or reference locator is ever
// in a body. No model call.
//
//   GET  /api/v1/holdings/{id}/facts                        resolved facts with their sources and alternatives; each source `page` is
//                                                           { pageId, blockIndex, documentKind: 'policy_schedule' | 'policy_wording' | ... | null }
//   GET  /api/v1/holdings/{id}/conflicts                    every conflict of the holding (pending and closed)
//   POST /api/v1/holdings/{id}/conflicts/{cid}/resolve      body { chosenFactId, alternativeIndex? }: the owner's choice
//   POST /api/v1/holdings/{id}/facts/{factId}/confirm       no body (any field is refused, 400): the owner confirms a printed reading of a
//                                                           personal value or product term; the server copies the value of that reading into a
//                                                           user_declaration row (capture_method reading_confirm, citing the reading). An insurer
//                                                           reading needs a quote. A missing, superseded or other holding's fact is 404
//
// A resolution is stored as a new user_declaration row (capture_method conflict_resolution, status user_confirmed); the machine
// readings stay. Wording shown to the owner around a choice on a product term is FOR LEGAL REVIEW; it never sends the owner to the insurer (T3.6c).

const FACTS = /^\/api\/v1\/holdings\/([^/]+)\/facts$/;
const CONFLICTS = /^\/api\/v1\/holdings\/([^/]+)\/conflicts$/;
const RESOLVE = /^\/api\/v1\/holdings\/([^/]+)\/conflicts\/([^/]+)\/resolve$/;
const CONFIRM = /^\/api\/v1\/holdings\/([^/]+)\/facts\/([^/]+)\/confirm$/;
const ID = /^[A-Za-z0-9_.:-]{1,100}$/;

const notFound = () => Object.assign(new Error('The holding was not found.'), { code: 'HOLDING_NOT_FOUND', statusCode: 404 });

// The holding is looked up by id, then the caller must hold the owner role in ITS household (ownership on every read and write).
export async function requireOwnedHolding({ services, principal, holdingId }) {
  if (!ID.test(holdingId)) throw notFound();
  const householdId = await services.holdingPipelineRepository.householdOfHolding(holdingId);
  if (!householdId) throw notFound();
  const roles = await services.households.listActiveRoles(householdId, principal.adultId);
  if (!roles.some(item => item.role === 'owner')) throw notFound();
  const holding = await services.holdingPipelineRepository.getHolding({ householdId, holdingId });
  if (!holding) throw notFound();
  return holding;
}

/** Returns a response for a holdings route, or null when the path is not one. */
export async function handleHoldingFactsRoute({ req, url, principal, services }) {
  const facts = url.pathname.match(FACTS);
  const conflicts = url.pathname.match(CONFLICTS);
  const resolve = url.pathname.match(RESOLVE);
  const confirm = url.pathname.match(CONFIRM);
  if (!((facts || conflicts) && req.method === 'GET') && !((resolve || confirm) && req.method === 'POST')) return null;
  if (!services.holdings.enabled()) throw Object.assign(new Error('Holdings are disabled.'), { code: 'HOLDINGS_DISABLED', statusCode: 503 });
  const holdingId = (facts ?? conflicts ?? resolve ?? confirm)[1];
  const holding = await requireOwnedHolding({ services, principal, holdingId });
  if (confirm) {
    if (!ID.test(confirm[2])) throw Object.assign(new Error('The reading was not found.'), { code: 'MEMORY_FACT_NOT_FOUND', statusCode: 404 });
    // An empty request needs no content type; a JSON body is read so that any field can be refused.
    const sent = req.headers['content-type'] ? await readBody(req) : {};
    const body = await services.holdings.confirmReading({ holding, factId: confirm[2], adultId: principal.adultId, body: sent });
    // Product analytics (ADR 0033): the fact class only, never the key, id or value. A replay adds nothing. No-op unless enabled and consented.
    const factClass = getPolicyFactKey(body.factKey)?.factClass;
    if (!body.replay && (factClass === 'personal_value' || factClass === 'product_term')) {
      void services.analytics?.track({ householdId: holding.householdId, event: 'reading_confirmed', properties: { fact_class: factClass } });
    }
    return { status: 200, body };
  }
  if (facts) return { status: 200, body: await services.holdings.facts({ holding }) };
  if (conflicts) return { status: 200, body: await services.holdings.conflicts({ holding }) };
  if (!ID.test(resolve[2])) throw Object.assign(new Error('The conflict was not found.'), { code: 'MEMORY_CONFLICT_NOT_FOUND', statusCode: 404 });
  const choice = await readBody(req);
  const body = await services.holdings.resolveConflict({ holding, conflictId: resolve[2], adultId: principal.adultId, body: choice });
  // Product analytics (ADR 0033): one allowlisted word, never a fact id or value. No-op unless enabled and consented.
  void services.analytics?.track({ householdId: holding.householdId, event: 'conflict_resolved', properties: { choice: choice?.alternativeIndex == null ? 'primary' : 'alternative' } });
  return { status: 200, body };
}
