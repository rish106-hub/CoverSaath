# Tasks: Razorpay payments, test mode (#204)

Decision record: `docs/adr/0042-razorpay-payments-test-mode.md`. If this file and the ADR disagree, the ADR wins; stop and report the conflict. Branch for the build: `feat/payments-204`, from `origin/main`. All backend tasks (P1 to P8) go into one PR.

**Line format.** `- [ ] P<n> <verb> <outcome> | module | files (exact, at most 6) | model | depends | verify: <command> [sec]`

P1 is allowed 7 files because trigger proofs must ship with their migration. Every other task stays capped at 6.

**Rules for every builder:**
- Synthetic data only: ids like `order_TEST...` and `pay_TEST...`, and secrets like `stub-secret-not-real`. Never a real key id, and never a key-shaped string after the `rzp_test_` or `rzp_live_` prefix in a committed file.
- No live Razorpay call and no network. Use `tests/support/razorpay-stub.mjs` (built in P3).
- Do not run `npm test`, `npm run check` or `scripts/verify.sh`. Run only the verify command on your line. Leave no background process. The main thread owns the full run on the shared local database.
- PostgreSQL tests need `TEST_DATABASE_URL`. Every verify command sets `REQUIRE_POSTGRES=1`, so a skipped test counts as a failure.
- **Reference code** (read-only, never edit): the draft lives at `/Users/rishavdewan/Developer/Product experiments/CoverSaath-pay1`. See its only `075_*.sql` file under `src/backend/database/postgres/migrations/`, `src/contracts/payment-plans.js` and `tests/payments-repository.test.mjs`, and the output of `git -C <that path> diff`. Copy from it only where a line below says to. The draft predates the 2026-11-27 amendment: never copy anything that ADR 0042 "Amendment 2026-11-27" items A1 to A8 remove.
- **Stop and report** (do not decide) when:
  - a Razorpay payload path or endpoint differs from ADR D2 or D3;
  - a test outside your verify list breaks;
  - a needed file is not on your line.

**Run order** (at most 2 builders at once): P1 and P3 → P2 and P4 → P5 → P6 → P7 and P9 → P8. Then the main thread runs `npm run check`, `npm run eval:safety` and `git diff --check`, and an Opus reviewer does an independent read-only review of migration 075, the webhook route, the apply path and the reconcile script. The PR opens only with 0 FIX-FIRST findings.

## Tasks

- [ ] P1 Add migration 075 and register its table and columns | backend/persistence | src/backend/database/postgres/migrations/075_payment_events.sql, src/backend/database/postgres/schema-expectations.js, src/contracts/data-purposes.js, tests/column-audit.test.mjs, tests/postgres-catalog-parity.test.mjs, tests/postgres-runner.test.mjs, tests/postgres-triggers.test.mjs | sonnet | - | verify: `REQUIRE_POSTGRES=1 node --test tests/postgres-catalog-parity.test.mjs tests/postgres-runner.test.mjs tests/postgres-triggers.test.mjs tests/column-audit.test.mjs tests/data-purposes.test.mjs tests/rls-coverage.test.mjs tests/database-schema.test.mjs && node scripts/check-migrations-append-only.mjs --base origin/main && git diff --check` [sec]
  - **Migration.** Copy the draft's 075 file to `075_payment_events.sql`, then make exactly the statement changes listed in ADR 0042 "Migration 075 statement changes from the draft file" (items 1 to 6):
    1. Comments say "ADR 0042" and describe only the objects this file creates.
    2. Delete every statement for the table, trigger, function and indexes that Amendment A1 removes, and remove that table's name from the RLS and revoke loop.
    3. Delete the `policy_slot_payments` column and the named check that Amendment A2 removes (from the `ADD COLUMN` list, the named-check block and the drop loop's `NOT IN` list), and the `payment_events` column that Amendment A2 removes.
    4. `policy_slot_payments_status_values` becomes `CHECK (status IN ('created', 'attempted', 'failed', 'paid'))`.
    5. Every rank `CASE` (the backfill `UPDATE`, `policy_slot_payments_status_rank_agree` and `policy_slot_payments_rank_guard_fn`) becomes `CASE status WHEN 'paid' THEN 1 ELSE 0 END`, and the `status_rank` column check becomes `BETWEEN 0 AND 1`.
    6. The `payment_events.event_type` check becomes `CHECK (event_type IN ('payment.authorized', 'payment.captured', 'payment.failed', 'order.paid', 'checkout.verified'))`.

    Every other statement stays as it is in the draft.
  - **Tables and columns:**
    - `policy_slot_payments` gains `plan_id`, `status_rank`, `attempted_at`, `superseded_at` and `updated_at`.
    - `payment_events` has the columns `id`, `household_id`, `order_row_id`, `provider_event_id`, `body_sha256`, `event_type`, `source`, `order_id`, `payment_id`, `amount_paise`, `currency`, `provider_status`, `error_code` and `received_at`.
  - **`schema-expectations.js`.** Apply the draft's diff for this file, leaving out every table, trigger, index and column that Amendment A1 and A2 remove.
  - **`data-purposes.js`:**
    - Add `plan_id`, `superseded_at` and `updated_at` to the `system` list of `policy_slot_payments`, and `status_rank` and `attempted_at` to its `financial` list.
    - Add `payment_events: entry('account_access', { financial: ['amount_paise', 'currency', 'provider_status'], derived_identifier: ['order_id', 'payment_id', 'provider_event_id', 'body_sha256'] }, ['id', 'household_id', 'order_row_id', 'event_type', 'source', 'error_code', 'received_at'])`.
    - Add no new category. Leave the notices untouched.
  - **`column-audit.test.mjs`.** Add a reasoned plain-column entry for every new column, in the same two maps that `policy_slot_payments` already uses (around lines 162 and 206).
  - **Catalog and runner tests.** Append `'075_payment_events.sql'` to both migration lists. In the parity test, set the frozen counts to the values the failing assertion output prints. State every count's old and new value in the hand-back.
  - **`postgres-triggers.test.mjs`.** Add one test for the rank triggers, using the file's existing helpers:
    1. Insert a `policy_slot_payments` row with status `created`: `status_rank` is 0.
    2. Update it to `paid` (with `payment_id` and `paid_at`): `status_rank` is 1.
    3. Update it back to `failed`: rejected with a message matching "status rank cannot decrease".
    4. Set `status_rank` to 9 directly: the row still reads `status_rank` 1.
    5. `proves('policy_slot_payments_rank_insert', 'policy_slot_payments_rank_update')`.
  - **Test cases** (covered by the existing tests above): every new column is classified, RLS is on and `anon` and `authenticated` are revoked on the new table, and the migration list is append-only.

- [ ] P2 Add the repository methods, erasure order and lifecycle entries for the payment stores | backend/repositories | src/backend/repositories/policy-slot-repository.js, src/backend/repositories/erasure-repository.js, src/contracts/data-lifecycle.js, docs/architecture/data-lifecycle.md, tests/support/erasure-world.mjs, tests/payments-repository.test.mjs | sonnet | P1 | verify: `REQUIRE_POSTGRES=1 node --test tests/payments-repository.test.mjs tests/data-erasure-proof.test.mjs tests/data-erasure-api.test.mjs tests/analytics-outbox.test.mjs tests/policy-slots.test.mjs && npm run check:architecture && git diff --check` [sec]
  - **Starting point.** Apply the draft's diff for `policy-slot-repository.js`, `erasure-repository.js` and `data-lifecycle.js`, leaving out everything Amendment A1 removes. In the lifecycle notes, "ADR 0041" becomes "ADR 0042". Copy the draft's `tests/payments-repository.test.mjs`, rename "ADR 0041" there too, and drop every case that touches what Amendment A1 to A3 remove.
  - **Id helper.** Export `newOrderRowId()`, which returns `'sp_' + randomUUID().replaceAll('-', '')` (35 characters). `insertOrder` uses `newOrderRowId()` as its default id.
  - **Methods** (signatures pinned; `db` is the services `database`, and inside `database.transaction` it uses the transaction client):
    - kept as they are: `counts(householdId)` (counts `paid`), `hasSchedule`, `findOrder(householdId, orderId)`, which now returns `orderOf(row)`;
    - from the draft: `findOpenOrder(householdId, planId)`, `supersede(householdId, id)`, `insertOrder({ id, householdId, adultId, planId, orderId, amountPaise, currency }) -> { order, inserted }`, `lockOrderByProviderId(db, orderId)`, `lockOrderByPaymentId(db, paymentId)`, `insertEvent(db, event) -> 'inserted' | 'duplicate'`, `listFacts(db, householdId, orderRowId, limit)`, `writeDerived(db, {...})`, `adoptOrphans(db, {...})` and `purgeOrphans(db, olderThanIso, limit)`;
    - new: `listOpenOrders(db, limit)` returns the orders with `status_rank = 0` and `superseded_at IS NULL` from every household, oldest first (`created_at`, then `id`), with `limit` capped at 100. Only the reconcile script (P7) calls it;
    - Keep `createOrder` and `markPaid` until P6 removes their callers.
  - **Erasure order** in `eraseHousehold`: `payment_events`, then `policy_slot_payments`.
  - **Lifecycle doc.** `docs/architecture/data-lifecycle.md` gets one row for `payment_events`, with the same text as its `data-lifecycle.js` note.
  - **Erasure world.** `tests/support/erasure-world.mjs` seeds one `payment_events` row pointing at the existing `pslot-${key}` row and carrying the household id, synthetic ids only.
  - **Test cases** to add on top of the draft's:
    - "ids: newOrderRowId is 35 characters and fits the 40-character receipt".
    - "listOpenOrders: returns only open, non-superseded orders, oldest first; paid and superseded rows are left out; limit is capped at 100".
    - "unauthorized household: findOrder and listFacts with household B's id return nothing for household A's rows".
    - "erasure: household erasure deletes events and orders; orphan events (null household) are untouched".
    - "replay after erasure: inserting the same provider_event_id as an orphan after erasure succeeds (the old dedupe row is gone) and holds no household id".

- [ ] P3 Extend the Razorpay adapter with test-key guard, webhook HMAC, order-payments fetch and stub | integrations/razorpay | src/integrations/razorpay/index.js, tests/support/razorpay-stub.mjs, scripts/razorpay-stub.mjs, tests/razorpay-adapter.test.mjs, .env.example | sonnet | - | verify: `node --test tests/razorpay-adapter.test.mjs tests/policy-slots.test.mjs tests/integrations.test.mjs && npm run check:architecture && git diff --check` [sec]
  - **Confirm the docs first.** Before coding, confirm from Razorpay's official docs: `GET /v1/orders/{id}/payments` and the webhook signature scheme. Record the URLs read in a header comment. Stop and report on any difference from ADR D2.
  - **`createRazorpayClient({ env, fetchImpl })`** returns a frozen object with these fields and methods:
    - `configured`, `liveKeyRefused`, `keyId`;
    - `createOrder({ amountPaise, receipt })`;
    - `verifyCheckoutSignature({ orderId, paymentId, signature })`, with `verifySignature` kept as an alias;
    - `verifyWebhookSignature({ rawBody, signature }) -> boolean`;
    - `fetchOrderPayments({ orderId }) -> [{ paymentId, status, amountPaise, currency }]`.
  - **`readRazorpayConfig(env)`.** It returns null unless `RAZORPAY_KEY_ID` matches `/^rzp_test_[A-Za-z0-9]+$/` and `RAZORPAY_KEY_SECRET` is set. A key id with the live prefix sets `liveKeyRefused: true`.
  - **Base URL.** It is `https://api.razorpay.com`. `RAZORPAY_API_BASE_URL` is accepted only if it matches `^http://(127\.0\.0\.1|localhost):\d{2,5}$`; any other value leaves the adapter unconfigured.
  - **Receipt.** A receipt longer than 40 characters throws `PAYMENT_PROVIDER_ERROR` before `fetch` is called. The silent `.slice(0, 40)` is removed.
  - **`verifyWebhookSignature`:**
    - `rawBody` must be a Buffer, otherwise it returns `false`.
    - The signature must match `/^[0-9a-f]{64}$/`.
    - It tries `RAZORPAY_WEBHOOK_SECRET`, then `RAZORPAY_WEBHOOK_SECRET_PREVIOUS`, each compared with `timingSafeEqual`.
    - It never throws.
  - **Allowlists.** Every response is checked against a field allowlist. No `email`, `contact`, `vpa`, `card` or `bank` field is ever returned.
  - **Stub.** `tests/support/razorpay-stub.mjs` exports `createRazorpayStub({ keySecret, webhookSecret }) -> { fetchImpl, calls, failNext(kind), pay(orderId), signedWebhook(event, payload, { eventId }) }`. It serves `POST /v1/orders` and `GET /v1/orders/{id}/payments` only. `kind` is one of `401`, `500`, `timeout` and `reset-after-send`. `scripts/razorpay-stub.mjs` serves the same routes on loopback, and its port comes from `--port`.
  - **`.env.example`.** Add the six names from ADR D12 with empty values and a comment saying "test mode only, ADR 0042".
  - **Test cases:**
    - a live-prefixed synthetic key id leaves the adapter unconfigured with `liveKeyRefused`;
    - a non-loopback base URL is refused;
    - a receipt of 41 characters throws and `fetch` is not called;
    - webhook signature: correct, wrong secret, previous secret, uppercase hex, 63 characters, non-Buffer body and a re-serialised body all behave as specified;
    - `fetchOrderPayments` drops an `email` field the stub injects;
    - no thrown error message and no recorded call log contains the key secret or the webhook secret.

- [ ] P4 Write the pure state derivation for orders | backend/services | src/backend/services/payment-state.js, tests/payment-state.test.mjs | sonnet | - | verify: `node --test tests/payment-state.test.mjs && npm run check:architecture && git diff --check`
  - **Exports:**
    - `PAYMENT_STATUS_RANK = { created: 0, attempted: 0, failed: 0, paid: 1 }`;
    - `ALLOWED_TRANSITIONS`, the ADR D5 table as a frozen map;
    - `derivePaymentStatus({ order, facts }) -> { status, rank, paymentId, paidAt, attemptedAt, extraCaptures, mismatched }`.
  - **Input shapes:**
    - `order`: `{ amountPaise, currency, paymentId, paidAt, attemptedAt }`;
    - `facts[]`: `{ eventType, paymentId, amountPaise, currency, providerStatus, receivedAt }`.
  - **Rules** (ADR D5):
    - A capture is `payment.captured`, `order.paid` or `checkout.verified`.
    - A capture whose amount or currency differs from the order is ignored and listed in `mismatched`.
    - The paid payment id is `order.paymentId` if set; otherwise the capture with the earliest `receivedAt`, ties broken by `paymentId`.
    - `extraCaptures` = captured payment ids other than the paid one, each with its amount.
    - The result never has a lower rank than the stored order's rank.
  - **Test cases:**
    - each of the four statuses is reached;
    - every permutation of a 4-fact set (authorized, failed, captured, `order.paid`) gives the same status;
    - adding any fact never lowers the rank;
    - a late failed after captured stays `paid`;
    - an amount mismatch is ignored and listed.

- [ ] P5 Add the shared apply path and the signed webhook route with dedupe and metric | backend/services, server | src/backend/services/payment-apply.js, src/backend/services/payment-webhook-service.js, src/server/routes/v1-backend-routes.js, src/backend/services/backend-services.js, src/shared/metrics/server-metrics.js, tests/payment-webhook.test.mjs | sonnet | P2, P3, P4 | verify: `REQUIRE_POSTGRES=1 node --test tests/payment-webhook.test.mjs tests/fss-notice-route.test.mjs tests/metrics.test.mjs tests/p1a-error-codes.test.mjs tests/p1-error-redaction.test.mjs tests/p1a-execution-policy.test.mjs tests/tenant-isolation-matrix.test.mjs tests/async-fail-closed.test.mjs tests/coverage-analysis-runtime.test.mjs tests/db-interface.test.mjs tests/idempotency-concurrency.test.mjs tests/logging-leak-review.test.mjs tests/ready-detail.test.mjs tests/structuring-failure-code.test.mjs tests/ocr-blocks-upgrade.test.mjs tests/policy-evidence-answer-regression.test.mjs tests/policy-evidence-discoverability.test.mjs tests/policy-evidence-persistence.test.mjs tests/policy-evidence-recall.test.mjs tests/policy-slots.test.mjs && npm run check:architecture && git diff --check` [sec]
  - **Confirm the payload paths first.** Before coding, confirm the paths in the ADR D3 table from Razorpay's webhook docs (`payment.*` and `order.paid` sample payloads), and record the URLs in a header comment. Stop and report on any difference.
  - **`payment-apply.js`** exports `createPaymentApplier({ database, repository, clock }) -> { applyFact({ match, fact, householdId }), adoptOrphansFor({ householdId, orderRowId, orderId }) }`.
    - `match` is `{ orderId }` or `{ paymentId }`.
    - `fact` is `{ providerEventId, bodySha256, eventType, source, orderId, paymentId, amountPaise, currency, providerStatus, errorCode }`.
    - `householdId` is optional. The verify path passes it, and a row from another household counts as not found.
  - **Inside `applyFact`,** in one `database.transaction(async () => ...)`, with no effect outside the database:
    1. `database.lock('payment_order', match.orderId ?? match.paymentId)`.
    2. Lock the order with `lockOrderByProviderId` or `lockOrderByPaymentId`.
    3. If there is no order, `insertEvent` with a NULL household and return `orphan`, or `duplicate` when the insert reports one.
    4. Otherwise `insertEvent` with the household and order row. A duplicate returns `duplicate`.
    5. `derivePaymentStatus` over `listFacts`, then `writeDerived`.
    6. Return `{ result: 'mismatch' | 'applied', order, derived, extraCapture }`, where `extraCapture` is true when the applied fact is a capture of a payment id listed in `derived.extraCaptures`.
  - **`payment-webhook-service.js`** exports `parseRazorpayEvent(json)`, a pure function returning `{ ignored: true }`, a fact, or throwing `WEBHOOK_BODY_INVALID` (400). It also exports `createPaymentWebhookService({ applier, repository, database, client, env, clock, onResult, onWarn }) -> { enabled(), receive({ rawBody, headers }) }`.
    - `enabled()` is `env.PAYMENTS_ENABLED === 'true'` and a non-empty `RAZORPAY_WEBHOOK_SECRET`.
    - A bad signature throws `WEBHOOK_SIGNATURE_INVALID` (401).
    - The event id is taken from `x-razorpay-event-id` (ADR D4).
    - An event type outside the four subscribed ones answers `ignored`, stores nothing and calls `onWarn('PAYMENT_EVENT_IGNORED', { eventType })`; no payload is logged (ADR D3).
    - After the apply, `purgeOrphans(database, now - 30 days, 100)` runs in its own transaction. A failure calls `onWarn('PAYMENT_ORPHAN_PURGE_FAILED')` and is otherwise swallowed.
    - `onResult(result)` is called after the commit. When `extraCapture` is true, it is also called once with `extra_capture`, and `onWarn('PAYMENT_EXTRA_CAPTURE', { orderRowId, paymentId })` writes a warn log line with those ids only.
  - **Route.** In `v1-backend-routes.js`, `POST /api/v1/payments/razorpay/webhook` goes directly after the `/api/v1/fss/notices` block. If `!services.paymentWebhook?.enabled()`, it throws `ROUTE_NOT_FOUND` (404). It reads the body with `readBinaryBody(req, { contentType: 'application/json', limitBytes: 65536 })` and passes the Buffer as it is. It answers `{ status: 200, body: { result } }`. On a refused signature or body, it calls `metrics?.recordPaymentWebhook?.('signature_invalid' | 'body_invalid')` and rethrows.
  - **`backend-services.js`:**
    - Build one `razorpay = options.razorpayClient ?? createRazorpayClient({ env })` (imported from `src/integrations/index.js`) and pass it as `client` to `createPolicySlotService`.
    - Build `paymentApplier = createPaymentApplier({ database, repository: policySlotRepository, clock })` and pass it to `createPolicySlotService` as `applier`; the service ignores it until P6.
    - Build `paymentWebhook = createPaymentWebhookService({ ... })`.
    - Return `paymentApplier` and `paymentWebhook`.
  - **`server-metrics.js`.** A counter `payment_webhook_results_total` with a `result` label from `oneOf(['applied','duplicate','ignored','orphan','mismatch','extra_capture','signature_invalid','body_invalid'])`, and a method `recordPaymentWebhook(result)`. The route calls it with the result of the service.
  - **Test cases:**
    - "webhook: off (404 ROUTE_NOT_FOUND) unless PAYMENTS_ENABLED is exactly true and a webhook secret is set".
    - "bad signature: missing, non-hex, wrong-length and wrong-secret signatures all answer the same 401 WEBHOOK_SIGNATURE_INVALID and store no row".
    - "bad signature: a re-serialised body with the same fields fails (signature is over the raw bytes)".
    - "rotation: a body signed with the previous secret is accepted".
    - "duplicate webhook: same event id again answers duplicate; same body under a new event id answers duplicate; one payment_events row; status unchanged".
    - "out of order: payment.captured and order.paid in any order end paid with identical order rows".
    - "late payment.failed after paid changes nothing".
    - "amount mismatch: answers mismatch, fact stored, status unchanged".
    - "extra capture: second captured payment on a paid order is recorded, counted once as extra_capture and logged with ids only; replay counts nothing; order stays paid".
    - "replay after erasure: after household erasure the same signed body answers orphan, the stored row has no household id, and an orphan older than 30 days is purged".
    - "unauthorized household: a webhook can never attach a payment to a household other than the order row's (payload notes naming household B are ignored)".
    - "guard: a foreign browser Origin is 403; no Origin with a PUBLIC_HOSTS host is accepted".
    - "body: signed body without order_id answers 400 WEBHOOK_BODY_INVALID; an event type outside the four answers ignored, stores no row and calls onWarn PAYMENT_EVENT_IGNORED with the event type only".
    - "privacy: email, contact and vpa canaries in the body appear in no stored column and no log line".
    - "concurrency: two different events for one order delivered at once both apply and the final status is correct".
    - "database down: insertEvent failing with DATABASE_UNAVAILABLE answers 503".

- [ ] P6 Make create idempotent, route verify through the apply path, add the order status lookup and the plan catalogue | backend/services, server/routes | src/contracts/payment-plans.js, src/backend/services/policy-slot-service.js, src/server/routes/policy-slot-routes.js, tests/policy-slots.test.mjs, tests/payment-create-order.test.mjs | sonnet | P5 | verify: `REQUIRE_POSTGRES=1 node --test tests/policy-slots.test.mjs tests/payment-create-order.test.mjs tests/payment-webhook.test.mjs tests/document-upload-api.test.mjs tests/tenant-isolation-matrix.test.mjs && npm run check:architecture && git diff --check` [sec]
  - **`payment-plans.js`.** Copy the draft's file, with the comment "ADR 0041" changed to "ADR 0042". The price is 19900 paise, confirmed by the owner (ADR "Owner decisions" 1).
  - **`createPolicySlotService({ repository, access, env, client, applier })`:**
    - The `price()` env read and `POLICY_SLOT_PRICE_PAISE` are removed; `pricePaise` comes from `PAYMENT_PLANS.policy_slot`.
    - `status({ principal, householdId, orderId })` returns the summary plus `order`. `order` is `null`, or `{ orderId, status, paid }` from `findOrder(householdId, orderId)`. An `orderId` failing `^[A-Za-z0-9_]{1,100}$` gives 400 `PAYMENT_ORDER_ID_INVALID`. An unknown order gives 404 `PAYMENT_ORDER_NOT_FOUND`.
    - `createOrder({ principal, householdId, planId })`, in this order:
      1. `requireEnabled`, then `requireHousehold(..., { write: true })`.
      2. `findPaymentPlan(planId ?? DEFAULT_PAYMENT_PLAN_ID)`, or 400 `PAYMENT_PLAN_UNKNOWN`.
      3. If a slot is free, 409 `POLICY_SLOT_AVAILABLE`.
      4. `findOpenOrder`. If its amount equals the plan price, return it with `reused: true`; otherwise `supersede` it.
      5. `id = newOrderRowId()`, then `client.createOrder({ amountPaise: plan.amountPaise, receipt: id })`.
      6. `insertOrder({ id, ... })`. If nothing was inserted, return the winner with `reused: true`.
      7. `applier.adoptOrphansFor(...)`.
      8. Return `{ orderId, amountPaise, currency, keyId, planId, reused }`.
    - `verify(...)` follows ADR D6 through `applier.applyFact({ match: { orderId }, householdId, fact: { providerEventId: 'checkout:' + paymentId, eventType: 'checkout.verified', source: 'checkout', orderId, paymentId, amountPaise: order.amountPaise, currency: order.currency } })`. It returns `{ status, paid, ...summary }`, with `paid` = (status is `paid`).
    - Remove the calls to `repository.createOrder` and `markPaid`, then delete those two repository methods.
  - **Routes.** `GET .../policy-slots` reads `url.searchParams.get('orderId')`. `POST .../orders` reads an optional body: with no body or `content-length: 0`, the input is `{}`. It answers 201 when `reused` is false and 200 when it is true. Update the header comment to the new answer shapes.
  - **Test cases:**
    - "create: double tap answers 201 then 200 reused with the same orderId and one Razorpay call".
    - "create: two concurrent creates leave one open order row and both answers carry the same orderId".
    - "create: empty body uses the default plan; unknown planId is 400 PAYMENT_PLAN_UNKNOWN; POLICY_SLOT_PRICE_PAISE set to 100 is ignored".
    - "create: slot free answers 409 POLICY_SLOT_AVAILABLE with no Razorpay call".
    - "create: the receipt sent equals the local row id (sp_ + 32 hex)".
    - "create: provider timeout answers 502 PAYMENT_PROVIDER_UNAVAILABLE and stores no row".
    - "create: an orphan fact for the new order id is adopted and the status derived".
    - "unauthorized household: status, create and verify with household B's token on household A answer 403 AUTH_HOUSEHOLD_MISMATCH and change no row".
    - "unauthorized household: verify of household B's order id through household A's path answers 404 PAYMENT_ORDER_NOT_FOUND".
    - "verify: bad signature answers 400 and stores no fact; a repeat verify is a no-op (one checkout fact)".
    - "status: ?orderId= returns order {orderId, status, paid}; malformed is 400; another household's is 404".

- [ ] P7 Add the reconcile and orphan purge script, plus the stubbed end-to-end journey | scripts | scripts/payments-reconcile.mjs, tests/payments-reconcile.test.mjs, tests/payments-e2e.test.mjs | sonnet | P5, P6 | verify: `REQUIRE_POSTGRES=1 node --test tests/payments-reconcile.test.mjs tests/payments-e2e.test.mjs tests/payment-webhook.test.mjs tests/payment-state.test.mjs && npm run check:architecture && git diff --check` [sec]
  - **Modes** (ADR D7):
    - `--reconcile` reads the open orders with `listOpenOrders(db, limit)` (status_rank 0, not superseded, oldest first). For each one it calls `client.fetchOrderPayments`, then `applier.applyFact` with `providerEventId: 'reconcile:' + paymentId + ':' + status` and `source: 'reconcile'`.
    - `--purge-orphans` runs the bounded orphan purge from ADR D10 once.
    - `--limit` caps both modes: default 20, at most 100.
  - **Script.**
    - **Arguments.** `scripts/payments-reconcile.mjs` parses its flags with `node:util` `parseArgs` in strict mode: `--reconcile`, `--purge-orphans` and `--limit` only.
    - **Database.** It opens the database the same way `scripts/retention-sweep.mjs` does.
    - **Output.** It prints one JSON line `{ ok, mode, code?, counts }` with no provider id and no secret.
    - **Exit codes.** 0 for ok, 1 for a coded refusal, 2 for a usage error. A usage header comment lists every mode.
  - **Test cases:**
    - "reconcile: a payment whose webhook and verify were both lost becomes paid; a second reconcile is a no-op".
    - "purge-orphans: deletes only orphans older than 30 days, at most --limit (default 20, at most 100)".
    - "script: bad flags exit 2; output contains neither secret".
  - **`payments-e2e.test.mjs`.** The stubbed HTTP journey through the existing household API harness:
    1. Create a household.
    2. The first schedule upload passes; the second answers 402 `PAYMENT_REQUIRED`.
    3. Create an order, pay through the stub, verify; the second upload passes.
    4. A duplicate webhook answers `duplicate`.
    5. Household erasure leaves no payment row.
    6. A replayed body answers `orphan`.

- [ ] P8 Document the test-mode setup, operation and rollback | docs | docs/runbooks/payments-test-mode.md, docs/iterations/LATEST.md | sonnet | P7 | verify: `git diff --check && ! grep -nE "rzp_(test|live)_[A-Za-z0-9]{6,}" docs/runbooks/payments-test-mode.md docs/iterations/LATEST.md`
  - **Runbook sections:**
    - Owner inputs (copy the list below);
    - Razorpay test dashboard setup (webhook URL, the four events, auto-capture on);
    - stubbed local run (`node scripts/razorpay-stub.mjs --port <p>` with `RAZORPAY_API_BASE_URL`);
    - sandbox run against Fly;
    - reconcile and purge commands, copied from the script's usage header;
    - webhook secret rotation (set `_PREVIOUS`, swap, then remove);
    - rollback (unset `PAYMENTS_ENABLED`; the destructive rollback in the migration header is for a synthetic-only project);
    - "FOR LEGAL REVIEW" on the price wording and the no-refund wording.
  - **`LATEST.md`.** One entry: what shipped, the flags (off by default) and what is unverified (the real sandbox run).

- [ ] P9 Update the BFF counterpart to the ADR D14 contract, with polling and mock adapter | CoverSaath-Frontend (sibling repo) | TBD-read (the builder reads the repo's payments adapter, server client, `/api/app/payments/*` routes, the Razorpay loader and the mock adapter before editing; at most 6 files) | sonnet | P6 | verify: TBD-read (the repo's own test command from its `package.json`, run on its payments test files, plus its typecheck) [sec]
  - **Contract (ADR D14):**
    - slots: `order: { orderId, status, paid } | null`, read with `?orderId=`;
    - order: request `{ planId? }`, answer `{ orderId, amountPaise, currency, keyId, planId, reused }`, with `keyId` checked against `^rzp_test_[A-Za-z0-9]+$`;
    - verify: answer `{ status, paid: boolean, ...slots }`.
  - **Behaviour:**
    - The order post is never retried automatically.
    - After a verify network failure, poll slots with `?orderId=` at most 5 times with backoff, until `order.paid` is true.
    - Pass the codes through: 402, 409, 400, 503 and 502.
    - The BFF never receives the webhook and holds no Razorpay secret.
    - The mock adapter simulates create, pay and verify with synthetic ids.
  - **Test cases:**
    - the schema accepts `reused` and `status`, and rejects a non-test key id;
    - polling stops when `paid` is true and after 5 tries;
    - order creation is never retried;
    - the mock flow reaches paid.
  - Ships with the backend PR, per the rule that every backend change gets a BFF counterpart.

## Owner inputs (names only, no values)

Needed for the test-mode E2E against the real Razorpay sandbox. The stubbed E2E (P7) needs none of these.

- **Fly secrets on `knowvia-api`:**
  - `RAZORPAY_KEY_ID` (a test key id);
  - `RAZORPAY_KEY_SECRET`;
  - `RAZORPAY_WEBHOOK_SECRET`;
  - optional during rotation: `RAZORPAY_WEBHOOK_SECRET_PREVIOUS`.
- **Fly settings (not secret):**
  - `PAYMENTS_ENABLED` set to `true`;
  - `PUBLIC_HOSTS` must include the public API hostname that Razorpay calls.
- **Razorpay test dashboard:**
  - webhook URL `https://<public API host>/api/v1/payments/razorpay/webhook`;
  - events `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`;
  - the secret equal to `RAZORPAY_WEBHOOK_SECRET`;
  - automatic capture on.
- **BFF:** no Razorpay secret (the public key id comes from the backend). The P9 builder confirms this after reading the repo.

## Owner decisions (confirmed 2026-11-27, ADR 0042)

1. The price is 19900 paise (Rs 199), confirmed.
2. No refunds by any path: CoverSaath never gives refunds to users.
3. Payment rows are erased with the household in test mode, confirmed. Erasure order: `payment_events`, then `policy_slot_payments`.

FOR LEGAL REVIEW: the no-refund wording and the price wording.
