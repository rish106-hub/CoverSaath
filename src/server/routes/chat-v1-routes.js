import { readBody } from '../http/request.js';

// Chat v1 routes. Off unless MEMORY_ENABLED is exactly "true" (503 MEMORY_DISABLED). A thread of another household and a
// missing thread answer the same 404 CHAT_THREAD_NOT_FOUND. The message is never logged or echoed outside the answer. No UIN, policy
// number or sealed value is in any body; facts_used carries ids, registry keys and the opened value of confirmed facts only.
//
//   POST /api/v1/chat/threads                body { household_id, holding_id? }                              -> 201 { thread }
//   POST /api/v1/chat/threads/{id}/turns     body { message, input_kind?, audio_document_id?, procedure? }  -> 200 text/event-stream
//   POST /api/v1/chat/nps                    body { score: 0..10 } or { dismissed: true }                     -> 200 { nps: { closed } }
//                                            (S5c; owner only; the score goes only to the consent-gated outbox, never to our database)
//   GET  /api/v1/chat/threads/{id}/turns?after=start|{assistantTurnId}                                      -> 200 { state, turns }
//                                            (B6; owner of the thread only; the stored answers a stalled stream did not deliver; no model call)
//   PUT  /api/v1/chat/turns/{id}/feedback    body { value: 'up'|'down', reasons? }                            -> 200 { feedback, changed }
//                                            (S5b; owner only; off with 503 CHAT_FEEDBACK_DISABLED unless CHAT_FEEDBACK_ENABLED is exactly "true")
//
// The turn is validated and authorised first (errors are ordinary JSON). The stream then carries events meta, delta*, answer, done
// (or one error event). The server layer writes the stream; this handler returns { status: 200, sse } where sse(write) runs the turn.

const THREADS = '/api/v1/chat/threads';
const TURNS = /^\/api\/v1\/chat\/threads\/([^/]+)\/turns$/;
const NPS = '/api/v1/chat/nps';
const FEEDBACK = /^\/api\/v1\/chat\/turns\/([^/]+)\/feedback$/;

export async function handleChatV1Route({ req, url, principal, services }) {
  // The feedback PUT is handled before the POST-only guard; the POST paths below are byte-identical to before.
  const feedbackPath = FEEDBACK.exec(url.pathname);
  if (feedbackPath && req.method === 'PUT') {
    const chat = services.chatV1;
    const result = await chat.setFeedback({ principal, turnId: feedbackPath[1], body: await readBody(req, { limitBytes: 512 }) });
    // Only a write that changed the row is an analytics event, so a resend never counts twice. Closed values only; a turn from before S5a has no outcome to send.
    if (result.changed) {
      void services.analytics?.track({ householdId: result.householdId, event: 'answer_feedback', properties: { value: result.value, ...(result.verdict ? { verdict: result.verdict } : {}), ...(result.fallback ? { fallback: result.fallback } : {}) } });
    }
    return { status: 200, body: result.body };
  }
  // B6: read of the caller's own stored answers; the query string is parsed and validated by the service.
  const turnsPath = TURNS.exec(url.pathname);
  if (turnsPath && req.method === 'GET') return { status: 200, body: await services.chatTurnRecovery.storedTurns({ principal, threadId: turnsPath[1], query: url.searchParams }) };
  if (req.method !== 'POST') return null;
  if (url.pathname === NPS) {
    const result = await services.chatV1.answerNps({ principal, body: await readBody(req, { limitBytes: 256 }) });
    // A resend of the same outcome changes nothing and sends nothing, so the score is counted once.
    if (result.changed) void services.analytics?.track({ householdId: result.householdId, event: result.score === null ? 'nps_dismissed' : 'nps_answered', properties: result.score === null ? {} : { score: result.score } });
    return { status: 200, body: result.body };
  }
  const turn = TURNS.exec(url.pathname);
  if (url.pathname !== THREADS && !turn) return null;
  const chat = services.chatV1;
  if (url.pathname === THREADS) return { status: 201, body: await chat.createThread({ principal, body: await readBody(req, { limitBytes: 1024 }) }) };
  const run = await chat.startTurn({ principal, threadId: turn[1], body: await readBody(req, { limitBytes: 4096 }) });
  return {
    status: 200,
    sse: async write => {
      const summary = await run.run(write);
      // Product analytics: intent, provider id, counts and a duration. Never the message or the answer.
      if (summary) {
        void services.analytics?.track({ householdId: summary.householdId, event: 'chat_turn', properties: { intent: summary.intent, provider: summary.provider, tokens: summary.tokens, ms: summary.ms, facts_used: summary.factsUsed } });
        // S5c: the outcome of the stored turn, closed values only. With the flag off nothing is sent (same gate as nps_due).
        if (summary.feedback) void services.analytics?.track({ householdId: summary.householdId, event: 'answer_shown', properties: { verdict: summary.verdict, fallback: summary.fallback, source: summary.source } });
      }
    },
  };
}
