// Fields every chat_answer v6 model output carries besides status, answer and factsUsed (headline, member, evidence).
// Stub models in chat tests spread these so they return the full v6 shape the output validator requires; tests that
// exercise the new fields themselves live in tests/chat-prompt-v6.test.mjs.
export const V6_FIELDS = Object.freeze({ headline: 'Answer from the documents.', member: null, evidence: [] });
