# ADR 0046: Insurer helpline and "who is covered" answered from memory without memory-first

- Status: Proposed (2026-12-02). Amends the gate of ADR 0041 (household cover memory, chat memory-first) for two intents. No schema, prompt, gateway or migration change.
- Spec: `docs/build/specs/S4.md`.

## Context

Prod evidence (2026-12-01): "What is the claims helpline number?" and "Claim kaise karun? Helpline number kya hai?" got "Your documents don't say." (the model path, guard drop `no_identifier_echo`), and "Policy mein kaun kaun cover hai?" got the generic help line. The offline replay (`npm run eval:chat-paths`) shows the same: the helpline rows end on not-found plus router. ADR 0041 already answers both from code-owned memory lines with no model call, but only behind `CHAT_MEMORY_FIRST_ENABLED`, which stays off in prod because it also opens renewal, premium, TPA, hospital and compare lookups that are not ready.

## Decision

- New narrow flag `CHAT_CONTACT_MEMBERS_ENABLED`, on only when exactly `true`. Unset, `false` or `TRUE` keep today's behaviour byte for byte.
- Gate in `chat-v1-service.js` (the `memoryAsked` line): the memory path runs when `memoryOn()` or (flag on and the household memory service exists and `memoryIntent(message)` is `contact` or `covered`). Every existing condition on that line (`mayReadFacts`, registry-id, claim-decision, personal-data, scope declines, schedule pointer) still applies first and unchanged, so the shortcut sits after every decline. The owner-only rule is unchanged: a non-owner never reaches memory and never sees a contact.
- Intent ownership stays in `src/features/household-memory/select.js`. Added phrasings: contact "helpline (number )?kya", "kisko call/phone kar", "(claim|insurer) ka number", "number do/dijiye/batao" only next to helpline, insurer or claim (the existing veto for doctor, ambulance, emergency, nominee and "my phone number" is kept); covered "kaun kaun cover/covered/insured", "kis kis ko cover", "who all are insured", "which family members are insured/covered". The covered additions sit in their own entry with a veto, so "which family members are covered for cataract" is not answered with the member list.

## Strict whole-question gate (fix round 1)

Opus review of PR #375 found that the loose intent plus a deny-list veto cannot be complete: "who is covered for cataract", "hospital helpline kya hai", "TPA helpline number kya hai" and "should I go to hospital? helpline kya hai" each reuse a trigger word and would have received the insurer helpline or the member list. The flag path in `chat-v1-service.js` therefore also requires `strictMemoryIntent(message)` (in `select.js`) to return the same intent as `memoryIntent(message)`. The strict matcher splits the question into sentences and accepts it only when every sentence fully matches one pinned helpline or member-list pattern, apart from a claim how-to preamble that is allowed next to a target sentence. Anything else keeps its old answer. The `memoryOn()` path is unchanged.

## Ops note (not part of this change)

Prod FSS `insurer_contacts` holds 0 rows today. Until contacts are loaded the contact card falls back to the fixed contact text. Loading contacts is a separate ops task.

## Rollback

Unset the flag or set it to anything but `true` and restart. No data to undo.
