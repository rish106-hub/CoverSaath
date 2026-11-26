import { HOUSEHOLD_MEMORY_VERSION } from '../../contracts/household-memory.js';

// The Household Cover Memory: one file of the whole household's cover, rendered on demand from rows that already exist (ADR 0041).
// Nothing is stored and no model is called. Off unless HOLDINGS_ENABLED and MEMORY_ENABLED are exactly "true" (503 HOLDINGS_DISABLED / MEMORY_DISABLED).
//
//   GET /api/v1/households/{id}/cover-memory                 200 text/markdown; charset=utf-8, cache-control: no-store
//   GET /api/v1/households/{id}/cover-memory?format=json    200 { version, generated_at, sections: [{ key, title, markdown, lines }] }
//     `format` other than json or markdown is 400 INVALID_REQUEST
//
// Owner adult only: a stranger, another household's id and a household member who is not the owner all answer the same 404 HOLDING_NOT_FOUND.
// A policy whose document grant is withdrawn shows as "Not shown: consent withdrawn"; the rest of the file is still served.
// The file is FOR the owner; a chat path must run it through the privacy gate before any model reads it. Reader-facing wording is FOR LEGAL REVIEW.
const COVER_MEMORY = /^\/api\/v1\/households\/([^/]+)\/cover-memory$/;

/** Returns a response for the cover-memory route, or null when the path is not it. */
export async function handleHouseholdMemoryRoute({ req, url, principal, services }) {
  const match = req.method === 'GET' ? COVER_MEMORY.exec(url.pathname) : null;
  if (!match) return null;
  const format = url.searchParams.get('format');
  if (format !== null && format !== 'json' && format !== 'markdown') throw Object.assign(new Error('format must be json or markdown.'), { code: 'INVALID_REQUEST', statusCode: 400 });
  const result = await services.householdMemory.build({ householdId: match[1], adultId: principal.adultId });
  if (format === 'json') {
    return { status: 200, cacheControl: 'no-store', body: { version: result.version ?? HOUSEHOLD_MEMORY_VERSION, generated_at: result.generatedAt, sections: result.sections } };
  }
  return { status: 200, contentType: 'text/markdown; charset=utf-8', cacheControl: 'no-store', text: result.markdown };
}
