// Insurer reply feature (T425a, ADR 0047): the public surface of the pure masking and topic-key helpers for a pasted insurer reply.
// Why it exists: routes and services reach the masking rules through this one entry, never the module files.
export { maskReplyText, pickTopicKeys, assertSafeToStore, MASK_MARKER, MAX_REPLY_CHARS, MAX_TOPIC_KEYS } from './mask.js';
