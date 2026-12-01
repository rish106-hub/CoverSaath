# RM2.1 evals - Confirm card carries UIN and insurerSlug (roadmap 2026-12, 2026-12-01)

Diff base: `git log -1 --format=%H -- docs/build/evals/RM2.1.md`.
Test env: `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=postgres://coversaath@localhost:54329/postgres`.
Note: the roadmap spec lives on branch `docs/roadmap-2026-12`; this file pins names from the code and the owner brief. Items marked "(pinned by evals)" are not in the spec.

## Why
The owner wants one card: insurer logo on the left, product name, UIN, then "this is the one I uploaded". Today the confirm_policy item holds
only `candidateId`, `insurerName`, `productName` (`holding-setup-service.js` `shownCandidate`, comment says "never the UIN"). The app cannot pick a
logo from a name, and the user cannot check the UIN against the document. A wrong insurer or UIN shown means a wrong confirm.

## Design (pinned)
1. Candidate (`holding-product-service.js` `candidates()`) gains `uin` (the value `profileUin(product.uinRaw)` gives; same helper `confirmProduct` uses)
   and `insurerSlug` (pinned by evals): lowercase kebab string from a closed map in `src/contracts/insurer-slugs.js`
   (export `INSURER_SLUGS`, frozen, insurer registry id -> slug; export `insurerSlugFor(insurerId)` returning the slug or `null`).
   Unknown insurer id -> `null`, never a guess from the name, never a thrown error.
2. Setup view `items[0]` for step `confirm_policy` becomes `{ candidateId, insurerName, productName, uin, insurerSlug }`. Still no other field.
3. `uin` is display only. `confirmProduct` still reads the UIN from the registry by `candidateId`; a `uin` or `insurerSlug` in a request body is
   rejected as today (`HOLDING_PRODUCT_INVALID`, 400).
4. Public registry fields only: the item carries nothing from the sealed profile (no policy number, member name, premium, date or any profile answer).
5. Contract change: the candidate DTO and the setup item DTO add two fields; listed in `src/contracts/` and the route/holding doc if one pins the shape.
   No new route, no new error code, no migration.

## Owned files
- `src/backend/services/holding-product-service.js` (only `candidates()` mapping)
- `src/backend/services/holding-setup-service.js` (only `shownCandidate`)
- `src/contracts/insurer-slugs.js` (new)
- `tests/holding-confirm-card-rm21.test.mjs` (new)
- existing tests that pin the item shape with exact equality (for example `tests/holding-setup-routes.test.mjs`, `tests/holding-product-*.test.mjs`):
  only add the two fields; never weaken an assert.

## Checks
1. New test file `tests/holding-confirm-card-rm21.test.mjs`, synthetic registry only, covers:
   (a) happy: registry product with `uinRaw` "SYNTH-UIN-0001" and a mapped insurer -> `candidates()` row has `uin` equal to `profileUin("SYNTH-UIN-0001")`
   and `insurerSlug` equal to the mapped slug; `GET` setup view at `confirm_policy` returns the same two values in `items[0]`.
   (b) unknown insurer: product whose insurer id is not in `INSURER_SLUGS` -> `insurerSlug === null`, `uin` still present, status 200, no throw.
   (c) every `INSURER_SLUGS` value matches `/^[a-z0-9]+(-[a-z0-9]+)*$/`; loop over every entry, not one sample; `insurerSlugFor('nope') === null`.
   (d) ownership: a second adult's token reading the first adult's holding setup view -> 403/404 as in existing routes tests; no `uin` in the body.
   (e) no member fallback: step `confirm_policy` view has no `members`, `householdMembers` or printed names beyond the item.
   (f) confirm still server-side: POST confirm with extra `uin: "X"` or `insurerSlug: "x"` -> 400 `HOLDING_PRODUCT_INVALID`; with a valid body the stored UIN is the
   registry one, not the one a client could send.
   (g) no candidate (detection fails or `products` missing) -> `items` is `[]`, not an item with null fields.
   (h) no sealed profile value: with a holding whose profile holds synthetic sealed values (for example name "Ravi Verma", policy number "SYNTH-POL-77"),
   the serialised `items` and the whole `confirm_policy` view contain none of them; `Object.keys(items[0])` equals exactly
   `candidateId, insurerName, productName, uin, insurerSlug`.
2. Red on diff base: 1a, 1b, 1c (module absent), 1h (keys differ); 1g stays green. Green on branch.
3. Regression, one run: `grep -rlE "holding-product-service|holding-setup-service|holding-setup|insurer-slugs" tests | xargs node --test`, plus `tests/tenant-isolation-matrix.test.mjs`; 0 fail, 0 skipped beyond clamd.
4. `npm run check:architecture` passes; `git diff --check` clean; diff lists only owned files; `git diff | grep -iE 'secret|password|api_key'` shows nothing new.
No npm test, no verify.sh, no server, no paid call, no background process left.
