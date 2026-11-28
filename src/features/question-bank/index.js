// Public entry for the chat question bank: common questions mapped by code to a canonical question, so chat can skip the paid router call.
// Callers import from here only, so the bank data and the matcher can change without touching the chat service.
export { QUESTION_BANK } from './bank.js';
export { BANK_MATCH_LIMITS, bankTokens, matchQuestion } from './match.js';
