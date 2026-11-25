// The one pattern for a "your policy" claim about the household's own document. Chat (chat-v1-service.js) refuses a model answer that rests on
// the insurer's lines alone and calls them the household's own; the policy digest line validator drops an insurer line that makes the same claim.
export const OWN_DOCUMENT_CLAIM = /\byour (?:own )?(?:policy|documents?|schedule|plan document)\b/i;
