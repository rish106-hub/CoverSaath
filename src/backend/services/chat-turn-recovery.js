import { memoryEnabled } from './memory-service.js';

// Stored-turn read for a stalled chat answer stream (B6, issue #694). The turn POST stores the assistant answer before the stream
// ends, so a client whose stream broke can fetch its own saved answer here instead of showing a timeout. Read only: no model call,
// no consent check (nothing leaves the household), no new store. Only the adult who created the thread may read it; a foreign,
// missing or other-member thread all answer the same 404 (the repository decides), so the route never confirms a thread exists.
// Plain-text recovery: structured parts of the live answer (facts, sources, card) are not stored, so they are returned empty.

const coded = (code, message, statusCode) => Object.assign(new Error(message), { code, statusCode });
const ID_SHAPE = /^[A-Za-z0-9_.:-]{1,100}$/;
const notFound = () => coded('CHAT_THREAD_NOT_FOUND', 'The chat thread was not found.', 404);

export function createChatTurnRecovery({ chatRepository, env }) {
  if (!chatRepository) throw new TypeError('A chat repository is required.');
  return Object.freeze({
    async storedTurns({ principal, threadId, query }) {
      if (!memoryEnabled(env)) throw coded('MEMORY_DISABLED', 'Memory is disabled.', 503);
      if (typeof threadId !== 'string' || !ID_SHAPE.test(threadId)) throw notFound();
      const keys = [...query.keys()];
      const afters = query.getAll('after');
      const after = afters[0];
      // The sent value is never echoed back, so a probe cannot reflect text through the error.
      if (keys.some(key => key !== 'after') || afters.length !== 1 || !(after === 'start' || ID_SHAPE.test(after))) throw coded('CHAT_REQUEST_INVALID', 'after is invalid.', 400);
      const stored = await chatRepository.storedAssistantTurns({ threadId, adultId: principal.adultId, after });
      const turns = stored.map(turn => ({
        turn_id: turn.id,
        status: turn.fallbackKind === 'none' ? 'evidence_found' : 'unknown',
        intent: turn.intent ?? 'unknown',
        answer: turn.text,
        answer_source: turn.answerSource ?? 'deterministic',
        facts_used: [],
        sources: [],
        card: null,
        computed: null,
        open_conflicts: [],
        created_at: turn.createdAt,
        recovered: true,
      }));
      return { state: turns.length === 0 ? 'pending' : 'answered', turns };
    },
  });
}
