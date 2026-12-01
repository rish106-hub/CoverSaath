// Cover profile route: GET /api/v1/households/{id}/cover-profile, the owner's one-call view of every holding's facts, setup step and people.
// Read only, no model call. Off unless HOLDINGS_ENABLED is exactly "true" (503 HOLDINGS_DISABLED). Owner adult only: a stranger, another
// household's id, a missing household and a member who is not the owner all answer the same 404 HOLDING_NOT_FOUND.
const COVER_PROFILE = /^\/api\/v1\/households\/([^/]+)\/cover-profile$/;

/** Returns a response for the cover-profile route, or null when the path is not it. */
export async function handleCoverProfileRoute({ req, url, principal, services }) {
  const match = COVER_PROFILE.exec(url.pathname);
  if (!match) return null;
  // Same behaviour as the household-memory route for other methods: the path is not served, so the router answers as for an unknown route.
  if (req.method !== 'GET') return null;
  const body = await services.coverProfile.build({ householdId: match[1], principal });
  return { status: 200, cacheControl: 'no-store', body };
}
