// Owner-run mode for `eval:questions`: asks an already-running CoverSaath API (existing /api/v1 routes only) about
// documents the owner has uploaded and verified. Opt-in: refuses unless RUN_POLICY_QUESTIONS_LIVE=1. Costs whatever the
// server's provider features cost. Nothing here logs the bearer token, answers, quotes or document text.
//
// Environment (names only; values are never printed):
//   RUN_POLICY_QUESTIONS_LIVE=1     explicit opt-in
//   EVAL_BASE_URL                   loopback only, e.g. http://127.0.0.1:8787. For the deployed API run `fly proxy 8787:8080 -a knowvia-api`
//                                   and point this at the local end; the eval never talks to a non-loopback host.
//   EVAL_BEARER_TOKEN               household bearer token
//   EVAL_HOUSEHOLD_ID               household that owns the documents
//   EVAL_HOLDING_ID                 optional; scopes each chat thread to one holding (as the app does)
//   EVAL_DOCUMENT_IDS               comma list of kind=documentId, e.g. schedule=<id>,terms=<id>
//   EVAL_CHAT_ROUTE                 optional; "legacy" uses POST /households/{id}/chat instead of chat v1 (default "v1")
//
// Routes used: GET /api/v1/documents/{id}/policy-facts (extraction); chat v1 (the path the app uses):
//   POST /api/v1/chat/threads {household_id, holding_id?} -> 201 {thread}, then POST /api/v1/chat/threads/{id}/turns {message}
//   -> text/event-stream (meta, delta*, answer, done | error). One NEW thread per question: a turn reads recent turns of its thread
//   (history questions, model prompt), so a shared thread would leak one question into the next answer.
// Own-document sources (kind wording|fact, document_id + page) map to the document kind; insurer_wording sources (FSS T&C, page only)
// map to { documentKind: 'insurer_wording', page }. Set expectedSource.documentKind to "insurer_wording" for such questions.
// Limit: the API returns only the sources cited by the answer, so "retrieved" is those cited sources. Retrieval recall
// therefore equals citation presence in this mode and cannot show a passage retrieved but not cited.

export const LIVE_FLAG = 'RUN_POLICY_QUESTIONS_LIVE';
const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

const isLoopbackHostname = hostname => {
  if (hostname === 'localhost' || hostname === '::1') return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(hostname)) return hostname.split('.').every(part => Number(part) >= 0 && Number(part) <= 255);
  return false;
};

export function readRealConfig(env) {
  if (env[LIVE_FLAG] !== '1') throw Object.assign(new Error(`Real mode is opt-in. Set ${LIVE_FLAG}=1 to run it against your own API and documents.`), { code: 'LIVE_NOT_ENABLED' });
  const missing = ['EVAL_BASE_URL', 'EVAL_BEARER_TOKEN', 'EVAL_HOUSEHOLD_ID', 'EVAL_DOCUMENT_IDS'].filter(name => !env[name]);
  if (missing.length) throw Object.assign(new Error(`Missing environment variables: ${missing.join(', ')}.`), { code: 'LIVE_CONFIG_MISSING' });
  const baseUrl = new URL(env.EVAL_BASE_URL);
  if (!['http:', 'https:'].includes(baseUrl.protocol)) throw Object.assign(new Error('EVAL_BASE_URL must be http or https.'), { code: 'LIVE_CONFIG_INVALID' });
  if (!isLoopbackHostname(baseUrl.hostname)) throw Object.assign(new Error('EVAL_BASE_URL must use a loopback host (localhost, 127.0.0.0/8, or ::1).'), { code: 'LIVE_CONFIG_INVALID' });
  const documents = new Map();
  for (const part of env.EVAL_DOCUMENT_IDS.split(',').map(text => text.trim()).filter(Boolean)) {
    const [kind, id] = part.split('=');
    if (!kind || !id || !DOCUMENT_ID_PATTERN.test(id)) throw Object.assign(new Error('EVAL_DOCUMENT_IDS must look like kind=documentId,kind=documentId.'), { code: 'LIVE_CONFIG_INVALID' });
    documents.set(id, kind);
  }
  if (!DOCUMENT_ID_PATTERN.test(env.EVAL_HOUSEHOLD_ID)) throw Object.assign(new Error('EVAL_HOUSEHOLD_ID has an invalid shape.'), { code: 'LIVE_CONFIG_INVALID' });
  if (env.EVAL_HOLDING_ID && !DOCUMENT_ID_PATTERN.test(env.EVAL_HOLDING_ID)) throw Object.assign(new Error('EVAL_HOLDING_ID has an invalid shape.'), { code: 'LIVE_CONFIG_INVALID' });
  const chatRoute = env.EVAL_CHAT_ROUTE || 'v1';
  if (!['v1', 'legacy'].includes(chatRoute)) throw Object.assign(new Error('EVAL_CHAT_ROUTE must be v1 or legacy.'), { code: 'LIVE_CONFIG_INVALID' });
  return { baseUrl: baseUrl.origin, token: env.EVAL_BEARER_TOKEN, householdId: env.EVAL_HOUSEHOLD_ID, holdingId: env.EVAL_HOLDING_ID || null, chatRoute, documents };
}

const stringify = value => (value === null || value === undefined ? null : typeof value === 'object' ? JSON.stringify(value) : String(value));

/** Incremental SSE parser: push(text) any number of times, then end(). Returns events { event, data } (data is the joined data lines). */
export function createSseParser() {
  let buffer = '';
  let event = 'message';
  let data = [];
  const events = [];
  const line = text => {
    if (text === '') { if (data.length) events.push({ event, data: data.join('\n') }); event = 'message'; data = []; return; }
    if (text.startsWith(':')) return;
    const at = text.indexOf(':');
    const field = at === -1 ? text : text.slice(0, at);
    const value = at === -1 ? '' : text.slice(at + 1).replace(/^ /, '');
    if (field === 'event') event = value; else if (field === 'data') data.push(value);
  };
  return {
    push(chunk) {
      buffer += chunk;
      const lines = buffer.split(/\r\n|\n|\r/);
      buffer = lines.pop();
      for (const text of lines) line(text);
      return events.splice(0);
    },
    end() { if (buffer !== '') { line(buffer); buffer = ''; } line(''); return events.splice(0); },
  };
}

/** Reads a chat v1 turn response into the answer event payload or throws LIVE_API_ERROR. Never echoes the body. */
export async function readTurnStream(response) {
  const parser = createSseParser();
  const decoder = new TextDecoder();
  let all = [];
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      all = all.concat(parser.push(typeof value === 'string' ? value : decoder.decode(value, { stream: true })));
    }
  } else {
    all = all.concat(parser.push(await response.text()));
  }
  all = all.concat(parser.end());
  if (all.some(item => item.event === 'error')) throw Object.assign(new Error('Chat turn returned an error event.'), { code: 'LIVE_API_ERROR' });
  const raw = all.find(item => item.event === 'answer');
  if (!raw) throw Object.assign(new Error('Chat turn ended without an answer event.'), { code: 'LIVE_API_ERROR' });
  try { return JSON.parse(raw.data); } catch { throw Object.assign(new Error('Chat answer event was not valid JSON.'), { code: 'LIVE_API_ERROR' }); }
}

/** Maps one chat reply (legacy or chat v1 answer event) to the harness result shape. Exported for tests; reads only returned fields. */
export function chatToResult(item, reply, documents, factValue) {
  const sources = Array.isArray(reply?.sources) ? reply.sources : [];
  const refs = [];
  for (const source of sources) {
    if (!Number.isInteger(source?.page)) continue;
    if (source.tier === 'insurer_wording' || source.kind === 'insurer_wording') { refs.push({ documentKind: 'insurer_wording', page: source.page }); continue; }
    const documentId = source.tier === 'household_evidence' ? String(source.evidenceId ?? '').split(':')[0] : (source.kind === 'wording' || source.kind === 'fact') ? String(source.document_id ?? '') : '';
    if (documents.has(documentId)) refs.push({ documentKind: documents.get(documentId), page: source.page });
  }
  const status = reply?.status ?? reply?.answerStatus;
  const answered = status === 'evidence_found' && refs.length > 0;
  const text = reply?.answer ?? reply?.reply;
  return { id: item.id, retrieved: refs, extractedValue: factValue, answer: { value: answered ? String(text ?? '') : null, citations: answered ? refs : [] } };
}

export function createRealPipeline(config, { fetchImpl = globalThis.fetch } = {}) {
  const call = async (path, init = {}) => {
    const response = await fetchImpl(`${config.baseUrl}${path}`, { ...init, headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json', ...init.headers } });
    if (!response.ok) throw Object.assign(new Error(`API call failed: ${init.method ?? 'GET'} ${path.replace(/[0-9a-f-]{16,}/gi, ':id')} returned ${response.status}.`), { code: 'LIVE_API_ERROR' });
    return response.json();
  };
  const askV1 = async message => {
    const created = await call('/api/v1/chat/threads', { method: 'POST', body: JSON.stringify({ household_id: config.householdId, ...(config.holdingId ? { holding_id: config.holdingId } : {}) }) });
    const threadId = created?.thread?.id;
    if (typeof threadId !== 'string' || !DOCUMENT_ID_PATTERN.test(threadId)) throw Object.assign(new Error('Chat thread creation returned no usable id.'), { code: 'LIVE_API_ERROR' });
    const path = `/api/v1/chat/threads/${encodeURIComponent(threadId)}/turns`;
    const response = await fetchImpl(`${config.baseUrl}${path}`, { method: 'POST', body: JSON.stringify({ message }), headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json', accept: 'text/event-stream' } });
    if (!response.ok) throw Object.assign(new Error(`API call failed: POST /api/v1/chat/threads/:id/turns returned ${response.status}.`), { code: 'LIVE_API_ERROR' });
    return readTurnStream(response);
  };
  return Object.freeze({
    async run(questions) {
      const facts = new Map();
      for (const documentId of config.documents.keys()) {
        const body = await call(`/api/v1/documents/${encodeURIComponent(documentId)}/policy-facts`);
        for (const fact of body.facts ?? []) if (fact.state !== 'unknown' && !facts.has(fact.factType)) facts.set(fact.factType, stringify(fact.value));
      }
      const results = [];
      for (const item of questions) {
        const reply = config.chatRoute === 'legacy'
          ? await call(`/api/v1/households/${encodeURIComponent(config.householdId)}/chat`, { method: 'POST', body: JSON.stringify({ message: item.question }) })
          : await askV1(item.question);
        results.push(chatToResult(item, reply, config.documents, item.expectedFactKey ? (facts.get(item.expectedFactKey) ?? null) : null));
      }
      return results;
    },
  });
}
