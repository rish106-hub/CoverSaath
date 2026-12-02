import { readBody } from '../http/request.js';

// Chat v1 routes (ADR 0031). Off unless MEMORY_ENABLED is exactly "true" (503 MEMORY_DISABLED). A thread of another household and a
// missing thread answer the same 404 CHAT_THREAD_NOT_FOUND. The message is never logged or echoed outside the answer. No UIN, policy
// number or sealed value is in any body; facts_used carries ids, registry keys and the opened value of confirmed facts only.
//
//   POST /api/v1/chat/threads                body { household_id, holding_id? }                              -> 201 { thread }
//   POST /api/v1/chat/threads/{id}/turns     body { message, input_kind?, audio_document_id?, procedure? }  -> 200 text/event-stream
//   PUT  /api/v1/chat/turns/{id}/feedback    body { value: 'up'|'down', reasons? }                            -> 200 { feedback, changed }
//                                            (S5b; owner only; off with 503 CHAT_FEEDBACK_DISABLED unless CHAT_FEEDBACK_ENABLED is exactly "true")
//
// The turn is validated and authorised first (errors are ordinary JSON). The stream then carries events meta, delta*, answer, done
// (or one error event). The server layer writes the stream; this handler returns { status: 200, sse } where sse(write) runs the turn.

const THREADS = '/api/v1/chat/threads';
const TURNS = /^\/api\/v1\/chat\/threads\/([^/]+)\/turns$/;
const FEEDBACK = /^\/api\/v1\/chat\/turns\/([^/]+)\/feedback$/;

export async function handleChatV1Route({ req, url, principal, services }) {
  // The feedback PUT is handled before the POST-only guard; the POST paths below are byte-identical to before.
  const feedbackPath = FEEDBACK.exec(url.pathname);
  if (feedbackPath && req.method === 'PUT') {
    const chat = services.chatV1;
    const result = await chat.setFeedback({ principal, turnId: feedbackPath[1], body: await readBody(req, { limitBytes: 512 }) });
    // Only a write that changed the row is an analytics event, so a resend never counts twice. Closed values only (ADR 0033); a turn from before S5a has no outcome to send.
    if (result.changed) {
      void services.analytics?.track({ householdId: result.householdId, event: 'answer_feedback', properties: { value: result.value, ...(result.verdict ? { verdict: result.verdict } : {}), ...(result.fallback ? { fallback: result.fallback } : {}) } });
    }
    return { status: 200, body: result.body };
  }
  if (req.method !== 'POST') return null;
  const turn = TURNS.exec(url.pathname);
  if (url.pathname !== THREADS && !turn) return null;
  const chat = services.chatV1;
  if (url.pathname === THREADS) return { status: 201, body: await chat.createThread({ principal, body: await readBody(req, { limitBytes: 1024 }) }) };
  const run = await chat.startTurn({ principal, threadId: turn[1], body: await readBody(req, { limitBytes: 4096 }) });
  return {
    status: 200,
    sse: async write => {
      const summary = await run.run(write);
      // Product analytics (ADR 0033): intent, provider id, counts and a duration. Never the message or the answer.
      if (summary) {
        void services.analytics?.track({ householdId: summary.householdId, event: 'chat_turn', properties: { intent: summary.intent, provider: summary.provider, tokens: summary.tokens, ms: summary.ms, facts_used: summary.factsUsed } });
      }
    },
  };
}
