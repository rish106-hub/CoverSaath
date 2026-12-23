# A5B-DECLINE evals (#852): one general decline rule for out-of-scope questions

Source design: hub `evidence-bundle/a5b-decline/DESIGN.md` and `adv/ADV.md` (module v2).

## Pass
1. `src/features/insurance-rules/general-decline.js` equals hub `a5b-decline/adv/general-decline.v2.js` byte for byte, except added comments.
2. `tests/general-decline.test.mjs` runs every corpus row (248; row a11 expects class `A`) and every adversarial probe row (155 must-not, plus decline rows) and passes:
   must-decline rows return their class; must-not rows return null; transform rows give the same verdict raw, after `withRelationWords`-style member tokens and after the identifier strip.
3. Service rows (`tests/chat-general-decline.test.mjs`, in-process service with stub gateway): a premium-quote question and an action request are declined with `declineKind` set
   when the model is down and when it answers unknown; a real policy question that reuses the trigger words ("Will I get a refund if I cancel?", "Is my sum insured enough for a 3 lakh bill?") is not declined.
4. `whichPolicyDeclined` in `src/features/policy-record/question-form.js` refuses a general-decline question (one must-still-refuse row).
5. Every test file in the saved closure list passes on a local PostgreSQL 17 run with `TEST_DATABASE_URL` pinned; the log has no "TEST_DATABASE_URL is not set" line; the file count matches the list.
6. `npm run check:architecture`, `npm run eval:safety`, `git diff --check origin/main HEAD` pass.

## Fail
Any must-not row declined; any existing decline test changed in its assert; any file outside the write list changed.
