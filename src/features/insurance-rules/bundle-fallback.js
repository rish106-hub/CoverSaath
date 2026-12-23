// B3 (#848): code-built answer when the model says unknown. Pure, no I/O. Read only when CHAT_BUNDLE_FALLBACK_ENABLED is exactly 'true'
// (the service checks the flag). FOR LEGAL REVIEW: every user-facing sentence in this file is draft wording, not final.
import { classifyChatMessage } from './chat-intent.js';

// Code text only (no model text): a Depends with why and what settles it. The lines themselves come from insurerPassageAnswer.
// Fail-safe: no negation word (not, no, excluded, never, ...) in these sentences, so the reason itself never reads as a No (measured: a
// "does not settle" reason on a card with no Depends rule gave 25 wrong verdicts on the dev set).
export const BUNDLE_UNKNOWN_REASON = "Depends - check with your insurer. The closest printed lines in your plan's wording are below; they are general plan text, unchecked for your case. What settles it: your insurer can confirm whether these lines apply to you."; // FOR LEGAL REVIEW
export const BUNDLE_UNKNOWN_REASON_VERDICT = "The closest printed lines in your plan's wording are below; they are general plan text, unchecked for your case. What settles it: your insurer can confirm whether these lines apply to you."; // FOR LEGAL REVIEW

// The code topic of a text: the sorted, de-duplicated topic keys classifyChatMessage reads from it (its TOPIC_RULES), the same reader that sets a
// turn's primaryKeys. An empty list means code reads no topic.
export const codeTopicOf = text => [...new Set(classifyChatMessage(String(text ?? '')).primaryKeys)].sort();

// True only when both sides have a code topic and the two topics are the same key set. WHY equality, not overlap: a relevance-floor pass shares
// words with the question but can be about a neighbouring topic ("waiting" lines for a maternity ask); the fallback shows a line only when code
// reads the very topic the person asked about. No topic on either side = false (no fallback).
export function sameCodeTopic(lineText, question) {
  const line = codeTopicOf(lineText);
  const asked = codeTopicOf(question);
  return line.length > 0 && line.length === asked.length && line.every((key, at) => key === asked[at]);
}
