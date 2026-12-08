import { readBody } from '../http/request.js';

// Adult attestation ("I am 18 or older", B21). Recording is always on; enforcement before a consent grant is in
// v1-backend-routes.js behind ADULT_ATTESTATION_REQUIRED. The caller is always the signed-in adult: no adult id is accepted in
// the body. Responses carry the kind, a version label and a boolean, never anything personal.
//
//   POST /api/v1/notice-acceptances                       body exactly { kind: 'adult_attestation', version, surface } -> 200 { kind, version, accepted: true }
//   GET  /api/v1/notice-acceptances?kind=adult_attestation -> 200 { kind, accepted, version }

const PATH = '/api/v1/notice-acceptances';
const KIND = 'adult_attestation';
const VERSION_PATTERN = /^[A-Za-z0-9_.-]{1,40}$/;
const SURFACES = new Set(['signup', 'onboarding', 'settings']);
const BODY_KEYS = new Set(['kind', 'version', 'surface']);

const invalid = message => Object.assign(new Error(message), { code: 'INVALID_REQUEST', statusCode: 400 });

function parseAttestationBody(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalid('A JSON object is required.');
  if (!Object.keys(body).every(key => BODY_KEYS.has(key))) throw invalid('Unexpected field in the attestation.');
  if (body.kind !== KIND) throw invalid('kind must be adult_attestation.');
  if (typeof body.version !== 'string' || !VERSION_PATTERN.test(body.version)) throw invalid('version is not valid.');
  if (!SURFACES.has(body.surface)) throw invalid('surface must be signup, onboarding or settings.');
  return { kind: body.kind, version: body.version, surface: body.surface };
}

export async function handleNoticeAcceptanceRoute({ req, url, principal, services }) {
  if (url.pathname !== PATH) return null;
  if (req.method === 'POST') {
    const { kind, version, surface } = parseAttestationBody(await readBody(req));
    await services.noticeAcceptances.record({ adultId: principal.adultId, kind, version, surface });
    return { status: 200, body: { kind, version, accepted: true } };
  }
  if (req.method === 'GET') {
    const kind = url.searchParams.get('kind');
    if (kind !== KIND) throw invalid('kind must be adult_attestation.');
    const { accepted, version } = await services.noticeAcceptances.get({ adultId: principal.adultId, kind });
    return { status: 200, body: { kind, accepted, version } };
  }
  return null;
}
