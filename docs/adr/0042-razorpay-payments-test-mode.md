# ADR 0042: Server-verified, idempotent Razorpay payments in test mode (extends migration 067)

- Status: Accepted (2026-11-27) for CoverSaath #204. The amounts and the three owner decisions at the end are carried over from the 2026-11-25 draft and are marked **owner to confirm**. Migration, security and payment changes need an independent read-only review (Opus) before the feature is called ready.
- Supersedes the unmerged draft "ADR 0041: Razorpay payments test mode" in the local `CoverSaath-pay1` worktree (base `4fc784d`, never on `main`). On `main`, number 0041 now belongs to the household cover memory, so this ADR is 0042. Every change from that draft is listed under "Changes from the 2026-11-25 draft", with its reason.
- Migration: `075_payment_events_refunds.sql`. `main` currently ends at `074_policy_digests.sql`.
- Builds on migration 067 (paid policy slots, owner decision 2026-11-15), ADR 0013 (column encryption and RLS), ADR 0019 (metrics registry) and the signed-notice pattern of ADR 0037 (`POST /api/v1/fss/notices`).
- Test mode only. Live Razorpay keys are refused until a later ADR allows them.
- FOR LEGAL REVIEW: the price wording, refund wording, receipt wording and the retention-versus-erasure rule in D11.
- Build tasks: `docs/build/payments-tasks.md` (P1 to P9).

## Context

**Already on `main` (read 2026-11-27 at `0974ef3`):**

- Migration 067 creates `policy_slot_payments`. It holds one row per Razorpay order, `status` is `created` or `paid`, and the row carries Razorpay ids only. RLS is on, and `anon` and `authenticated` are revoked. The table is erased with the household (`src/contracts/data-lifecycle.js`, `src/backend/repositories/erasure-repository.js`).
- `src/integrations/razorpay/index.js` provides two calls. `createOrder` is a `fetch` with Basic auth, a 10 s timeout, no retry, and the receipt cut to 40 characters. `verifySignature` is HMAC-SHA256 of `order_id|payment_id` under the key secret, compared with `timingSafeEqual`.
- `src/backend/services/policy-slot-service.js` and `src/server/routes/policy-slot-routes.js` provide three routes: `GET /api/v1/households/{id}/policy-slots`, `POST .../policy-slots/orders` and `POST .../policy-slots/verify`. They are off unless `PAYMENTS_ENABLED` is exactly `true`. The price comes from the env variable `POLICY_SLOT_PRICE_PAISE`, default 19900.
- The upload gate is `assertCanAddSchedule` (`v1-backend-routes.js` around line 868). Allowed schedules = 1 free + the number of paid rows.
- Since the draft's base, `main` changed only `backend-services.js` and `v1-backend-routes.js`, both to wire the household cover memory. No payment file changed, so the draft's analysis of the code still holds.

**Gaps for #204** (each one confirmed in the code on `main`):

1. **No webhook.** If the person pays and then closes the tab, verify is never called and the payment is never recorded. A refund made in the Razorpay dashboard is never seen.
2. **Only two states.** 067's check `(status = 'paid') = (payment_id IS NOT NULL AND paid_at IS NOT NULL)` leaves no room for a refunded state.
3. **No refund path.**
4. **Create is not idempotent.** A doubled tap mints a second order. The receipt `slot-${Date.now()}` matches no local row.
5. **Bug:** `verify()` on an order whose status is neither `created` nor `paid` answers `paid: true`, although `markPaid` changed nothing.
6. **Unreviewed price.** The price can be changed through an env variable with no code review.

**Razorpay facts** (recorded in the 2026-11-25 draft from Razorpay's official docs; re-confirmed in P3 and P5 before wiring, as `src/integrations/AGENTS.md` requires):

- Webhooks carry `X-Razorpay-Signature`: HMAC-SHA256 of the raw request body under a webhook secret that is separate from the API key secret.
- `x-razorpay-event-id` is unique per event, and an event may be delivered more than once.
- Refund: `POST /v1/payments/{id}/refund` with the body `amount` (paise), `speed`, `receipt` and `notes`. The `X-Refund-Idempotency` header takes 10 or more characters from `[A-Za-z0-9_-]`, needs the same body on every retry, and answers 409 while an earlier request with the same key is still processing. Refund status is `pending`, `processed` or `failed`.
- An order `receipt` is at most 40 characters.
- Still to confirm from the docs:
  - the exact webhook payload paths (pinned as expected values in D3);
  - the refund `receipt` length limit;
  - `GET /v1/orders/{id}/payments`.

## Decision

**D1. Plan catalogue in code. The server sets the amount.**
- `src/contracts/payment-plans.js` is a frozen module: `PAYMENT_PLANS = { policy_slot: { id: 'policy_slot', amountPaise: 19900, currency: 'INR', grants: 'policy_slot' } }`, plus `DEFAULT_PAYMENT_PLAN_ID` and `findPaymentPlan(planId)`, which checks own properties only.
- **Owner to confirm:** 19900 paise (Rs 199). It matches the 067 comment and today's default.
- A client sends at most a `planId`. Every amount is an integer number of paise.
- Every provider amount (the create response, a webhook payment, a refund) is compared with the stored row, never with anything the client sent.
- `POLICY_SLOT_PRICE_PAISE` is retired: the code stops reading it.

**D2. Adapter: extend `src/integrations/razorpay/index.js`, using `fetch` and no SDK.**

| Operation | Endpoint | Timeout | Retry | Idempotency |
| --- | --- | --- | --- | --- |
| `createOrder({ amountPaise, receipt })` | `POST /v1/orders` | 10 s | 0 | A retry could mint a second order, and an unpaid orphan order costs nothing. `receipt` = the local row id (D9 format, 35 characters). A receipt longer than 40 characters throws `PAYMENT_PROVIDER_ERROR` instead of being cut. |
| `verifyCheckoutSignature({ orderId, paymentId, signature })` | local | - | - | HMAC-SHA256(`order_id\|payment_id`, key secret). Hex format check `^[0-9a-f]{64}$`, then `timingSafeEqual` on two 32-byte buffers. The existing `verifySignature` is renamed and its old name kept as an alias. |
| `verifyWebhookSignature({ rawBody, signature })` | local | - | - | HMAC-SHA256 over the raw body **Buffer** under `RAZORPAY_WEBHOOK_SECRET`, then under `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` if that is set. Same format check before `timingSafeEqual`, so buffers of unequal length never reach the compare. No webhook secret means `false`. |
| `createRefund({ paymentId, amountPaise, receipt, idempotencyKey })` | `POST /v1/payments/{id}/refund` | 10 s | 2, only on a network error or a 5xx, with the same key and body | `X-Refund-Idempotency` = `receipt` = the local refund id. `speed: 'normal'`. |
| `fetchOrderPayments({ orderId })` | `GET /v1/orders/{id}/payments` | 10 s | 2 | Read-only. Used by reconcile (D7). |

- **Test mode only.** `configured` is true only when `RAZORPAY_KEY_ID` matches `^rzp_test_[A-Za-z0-9]+$` and `RAZORPAY_KEY_SECRET` is set. A live key leaves the adapter unconfigured, and `liveKeyRefused` is `true`.
- **Base URL.** It is `https://api.razorpay.com`, unless `RAZORPAY_API_BASE_URL` is a loopback URL (`http://127.0.0.1:<port>` or `http://localhost:<port>`, for the stub). Any other value is refused, so the key secret can never be sent off-site.
- Response bodies are shape-checked against an allowlist. Provider text never reaches a client or a log.

**D3. Webhook route `POST /api/v1/payments/razorpay/webhook`.** It is placed directly after `/api/v1/fss/notices` and before `services.access.authenticate`. No bearer token is needed: the HMAC over the raw body is the credential. Steps, in order:
1. If `services.paymentWebhook.enabled()` is false (`PAYMENTS_ENABLED` is not exactly `true`, or no `RAZORPAY_WEBHOOK_SECRET`), answer 404 `ROUTE_NOT_FOUND`.
2. Read the body with `readBinaryBody(req, { contentType: 'application/json', limitBytes: 65536 })`. Keep it as a Buffer and never re-serialise it.
3. Check the signature over those exact bytes, before any JSON parse. Every refusal is the same 401 `WEBHOOK_SIGNATURE_INVALID`, and nothing from the body is logged.
4. Parse and allowlist the fields. A body that is signed but fails the allowlist answers 400 `WEBHOOK_BODY_INVALID` (Razorpay redelivers, and the counter shows it).
5. Dedupe and apply in one transaction (D4, D5).

The service throws every code (`src/backend/services/payment-webhook-service.js`). The route throws only `ROUTE_NOT_FOUND`, which is already in `src/contracts/error-codes.js` (`tests/p1a-error-codes.test.mjs` scans the routes file).

**Expected payload paths** (P5 confirms them against Razorpay's docs and stops if they differ):

| Event | Field paths read |
| --- | --- |
| Every event | `event` |
| `payment.authorized`, `payment.captured`, `payment.failed` | `payload.payment.entity.{id, order_id, amount, currency, status, error_code}` |
| `order.paid` | `payload.order.entity.{id, amount, currency}` and `payload.payment.entity.{id, amount, currency, status}` |
| `refund.created`, `refund.processed`, `refund.failed` | `payload.refund.entity.{id, payment_id, amount, currency, status, receipt}` |

**Answers:**

| Outcome | HTTP | Body |
| --- | --- | --- |
| Applied | 200 | `{ result: 'applied' }` |
| Already seen | 200 | `{ result: 'duplicate' }` |
| Event type not subscribed | 200 | `{ result: 'ignored' }` (nothing stored) |
| Unknown order (D10) | 200 | `{ result: 'orphan' }` |
| Amount or currency differs from the row | 200 | `{ result: 'mismatch' }` (fact stored, ignored by D5) |
| Bad signature | 401 | `WEBHOOK_SIGNATURE_INVALID` |
| Signed but malformed | 400 | `WEBHOOK_BODY_INVALID` |
| Database error | 503 | `DATABASE_UNAVAILABLE` (Razorpay redelivers) |

- **Host and Origin guard.** `assertLocalRequest` gets no bypass.
  - Razorpay sends `Host` = the public host, which is accepted once it is in `PUBLIC_HOSTS`.
  - Razorpay sends no `Origin` and no `Sec-Fetch-Site`, so those checks pass as written.
  - A browser request with a foreign `Origin` is still refused with 403. A test pins both cases.
- **Metrics.** `payment_webhook_results_total{result}` is a new counter in `src/shared/metrics/server-metrics.js` (`recordPaymentWebhook(result)`). `result` takes values from `applied`, `duplicate`, `ignored`, `orphan`, `mismatch`, `extra_capture`, `signature_invalid` and `body_invalid`.
- **Subscribed events:** `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, `refund.created`, `refund.processed`, `refund.failed`.
- The webhook goes straight to the backend, never through the BFF.

**D4. Event dedupe keys and replay.**
- The table `payment_events` holds one row per accepted fact and has two unique keys:
  - `provider_event_id`: the `x-razorpay-event-id` value if it matches `^[A-Za-z0-9_]{1,64}$`, otherwise `body:<sha256>`.
  - `body_sha256`: the hex SHA-256 of the raw body.
- The event-id header is not covered by the signature. A captured body replayed under a new header therefore still hits the body-hash key and answers `duplicate`.
- **Inserts.** `INSERT ... ON CONFLICT DO NOTHING`. A duplicate returns before any status is derived again.
- **Facts from other sources:**

| Source | `provider_event_id` | `body_sha256` | `event_type` |
| --- | --- | --- | --- |
| Checkout verify | `checkout:<payment_id>` | NULL | `checkout.verified` |
| Reconcile | `reconcile:<payment_id>:<status>` | NULL | the matching `payment.*` type |

- **Stored columns.** Ids, amount, currency, enums, `provider_status`, `error_code` (only if it matches `^[A-Z_]{1,64}$`) and `received_at`. The raw body is never stored: Razorpay payment entities carry e-mail, phone, VPA and card fields, and no allowlist ever reads them.
- **Replay backstop.** Razorpay signs no timestamp and redelivers for hours, so a freshness window is not possible. A replay that slips past both keys still cannot lower any state (D5).

**D5. State machine: derived, monotonic, independent of arrival order.**
- `policy_slot_payments.status` takes the values `created | attempted | failed | paid | partially_refunded | refunded`.
- One pure function, `derivePaymentStatus({ order, facts, refunds })` in `src/backend/services/payment-state.js`, recomputes it. It runs inside the transaction that adds the fact, under `database.lock('payment_order', orderId)` and `SELECT ... FOR UPDATE` on the order row.
- It returns `{ status, rank, paymentId, paidAt, attemptedAt, refundedPaise, extraCaptures: [{ paymentId, amountPaise }] }`.
- Facts are only ever added, so any arrival order gives the same status.

| Status | Rank | Reached when |
| --- | --- | --- |
| `created` | 0 | The order row exists and there are no payment facts. |
| `attempted` | 0 | At least one payment id has been seen, none is captured, and at least one has not failed. |
| `failed` | 0 | Every seen payment failed and none is captured. Not terminal: Checkout lets the person retry on the same order. |
| `paid` | 1 | A capture whose amount and currency equal the row's. Counts as a capture: `payment.captured`, `order.paid`, `checkout.verified`, or a refund naming the payment. |
| `partially_refunded` | 2 | 0 < sum of `processed` refunds of the paid payment id < `amount_paise`. |
| `refunded` | 3 | Sum of `processed` refunds of the paid payment id = `amount_paise`. |

**Allowed transitions.** Any move that is not listed is impossible, because ranks never fall.

| From | To |
| --- | --- |
| `created` | `attempted`, `failed`, `paid` |
| `attempted` | `failed`, `paid` |
| `failed` | `attempted`, `paid` |
| `paid` | `partially_refunded`, `refunded` |
| `partially_refunded` | `refunded` |
| `refunded` | none (terminal) |

- **Defence in depth:**
  - the repository's `writeDerived` uses `WHERE status_rank <= :rank`;
  - `BEFORE INSERT` and `BEFORE UPDATE` triggers recompute `status_rank` from `status` and raise when the rank would fall;
  - named checks tie `payment_id` and `paid_at` to rank ≥ 1.
- **Paid payment id.** The first one written wins (`COALESCE`). A late `payment.failed` after `paid` is recorded and changes nothing.
- **Extra capture (no double charge).** A second captured payment id on an order that is already paid is returned in `extraCaptures`. In the same transaction, the applier inserts a `payment_refunds` row with `source = 'system'`, `reason_code = 'duplicate_payment'`, `status = 'requested'` and `amount_paise` = that payment's amount. The insert uses `ON CONFLICT DO NOTHING` on `payment_refunds_one_system_per_payment`. The operator sends it with `--drain` (D7). Refunds of an extra payment never count toward the order's `refunded_paise`.
- **Slot entitlement** (deterministic): allowed schedules = 1 + the count of orders in `paid` or `partially_refunded`. A fully refunded order stops counting. Schedules already uploaded are never deleted (owner decision 1).

**D6. Checkout verify goes through the same apply path.**
- `POST .../policy-slots/verify` does five things, in order:
  1. checks ownership;
  2. finds the order by `(household_id, order_id)`, answering 404 `PAYMENT_ORDER_NOT_FOUND` otherwise;
  3. answers 400 `PAYMENT_SIGNATURE_INVALID` if the order already holds a different paid payment id;
  4. verifies the signature, answering 400 `PAYMENT_SIGNATURE_INVALID` if it fails;
  5. applies a `checkout.verified` fact whose amount is the row's amount (the signature binds the payment to the server-created order).
- It answers `{ status, paid, ...slots }`, with `paid` = status ∈ {`paid`, `partially_refunded`}. This fixes the bug where a refunded order answered `paid: true`.
- The signature alone may count as `paid` because Razorpay enforces the order amount (no partial payments) and auto-capture is on (owner setup). A capture that fails reaches us later as a `refund.*` webhook.

**D7. Refund path: Razorpay dashboard or operator script. No HTTP refund route.**
1. **Dashboard refunds.** They arrive as `refund.*` webhooks and create or update `payment_refunds` rows (`source = 'provider'`).
2. **Operator script** `scripts/payments-refund.mjs`, run on the machine with `DATABASE_URL` and the Razorpay settings. It calls `createPaymentRefundService` (`src/backend/services/payment-refund-service.js`) and has these modes:

| Mode | What it does |
| --- | --- |
| `--order <order_id> --amount-paise <n> --reason <code>` | Checks the order is `paid` or `partially_refunded`. Checks that requested + pending + processed refunds of the paid payment id, plus `n`, stay ≤ `amount_paise`. Refuses (`REFUND_IN_FLIGHT`) while a `requested` refund exists for that payment. Inserts and commits the `requested` row (id `rf_` + 32 hex) **before** the call, then calls `createRefund`, then stores the provider id and status. |
| `--resume <refund_id>` | Sends the same key and the same body again. |
| `--drain [--limit <n>]` | Sends every `requested` refund with `source = 'system'` (extra captures), up to `n` (default 20, at most 100). |
| `--reconcile --order <order_id>` | Reads `fetchOrderPayments` and applies each payment as a reconcile fact. This recovers a payment whose webhook and verify were both lost. |
| `--purge-orphans` | Runs the bounded orphan purge from D10 once. |

- **Matching refund webhooks.** First by `provider_refund_id`, then by `receipt` = local id (this covers a webhook that lands before the script has stored the provider id). If neither matches, a new `provider` row is inserted.
- **Refund states:** `requested → pending → processed | failed`, and `requested → processed | failed` directly. `processed` and `failed` are terminal (a trigger enforces this). A webhook that tries to move a terminal refund is recorded and ignored.
- **Reason codes** form a closed enum: `duplicate_payment`, `service_not_delivered`, `goodwill`, `test`. No free text is stored.
- The script writes one counts-only audit line on stdout as JSON.
- **Rejected: a refund route gated on the bootstrap token.** The internet-facing BFF holds that token, so one compromise of the BFF would be able to refund any household. Shell access to the machine is the narrower privilege.

**D8. Household ownership.**
- The household routes call `access.requireHousehold(principal, householdId, { write: true })` for create and verify, and the same without `write` for status. A token for another household gets 403 `AUTH_HOUSEHOLD_MISMATCH` before any lookup.
- Every household query filters on `household_id`.
- The webhook, the reconcile mode and the refund script resolve the household only from the stored order row. Payload `notes`, `receipt` and every other provider-echoed field are never trusted for ownership.

**D9. Stored data, ids, sealing and RLS.**
- **No personal data.** No card, UPI, bank, e-mail, phone or name is stored: only opaque ids, amounts, currency, enums, a body hash and timestamps. So no column is sealed.
- **Sealing rule for later fields.** Any later field holding free text (for example a refund note) must be sealed through `column-crypto.js` (AAD `table.column.rowId`) and come with a raw-column test.
- **Local ids:**
  - order rows: `sp_` + 32 lowercase hex characters (`randomUUID()` without dashes), 35 characters;
  - refund rows: `rf_` + 32 hex characters;
  - both fit the 40-character receipt and the 10-character minimum of the idempotency key.
- **Migration 075** reuses the draft's file. The statement changes are listed below. It is migration-sensitive because it swaps 067's constraints. It is safe to run more than once.
  - **`policy_slot_payments` gains** the columns `plan_id`, `status_rank`, `attempted_at`, `refunded_paise`, `superseded_at` and `updated_at`.
  - **Checks.** 067's two auto-named checks are dropped. The named checks `policy_slot_payments_status_values`, `_status_rank_agree`, `_paid_needs_payment` and `_refunded_bounds` are added.
  - **One open order.** A partial unique index `policy_slot_payments_one_open_order (household_id, plan_id) WHERE status_rank = 0 AND superseded_at IS NULL` is created. It is built only after older duplicate open rows are marked `superseded_at`.
  - **Rank triggers.** `policy_slot_payments_rank_insert` and `policy_slot_payments_rank_update` are added.
  - **New tables.** `payment_events` and `payment_refunds`, with the terminal trigger `payment_refunds_terminal_guard`.
  - **RLS.** It is enabled on both new tables, and `anon`, `authenticated` and `PUBLIC` are revoked in the same migration (`tests/rls-coverage.test.mjs`).
- **Registries updated with 075** (the draft missed these, and the tests fail without them):
  - `src/contracts/data-purposes.js`: both tables under `account_access`, with only the `financial` and `derived_identifier` categories, so the account notice needs no change;
  - `tests/column-audit.test.mjs`;
  - `schema-expectations.js`;
  - the frozen catalog counts and migration lists in `tests/postgres-catalog-parity.test.mjs` and `tests/postgres-runner.test.mjs`.

**D10. Failure modes and idempotency keys.**

| Case | Key | Handling |
| --- | --- | --- |
| Doubled or retried create | `policy_slot_payments_one_open_order` | Reuse the household's open order if its amount equals the plan price: 200 with `reused: true`. A new order answers 201 with `reused: false`. Two concurrent creates both call Razorpay. One insert wins (`ON CONFLICT DO NOTHING`, then re-select), and the loser returns the winner's order while its own Razorpay order is left as a harmless unpaid orphan. If the price changed, the open order is superseded and a new one is created. |
| Create when a slot is already free | - | 409 `POLICY_SLOT_AVAILABLE`, and no order is created. This stops a second purchase while a paid slot is unused. |
| Network uncertain on create | - | No retry, 502 `PAYMENT_PROVIDER_UNAVAILABLE`, and nothing is stored. Nobody received the orphan order's id, so nobody can pay it. |
| Duplicate or replayed webhook | `provider_event_id`, `body_sha256` | Answer `duplicate` and make no state change. |
| Webhook before the order commits | `payment_events.order_id` | Store an orphan fact (`household_id` and `order_row_id` NULL, ids and amounts only) and answer 200 `orphan`. Order creation adopts matching orphans in its own transaction and derives the status again. |
| Orphan cleanup | - | Orphans older than 30 days are deleted, at most 100 per webhook call (in a separate transaction; a failure is logged as a code and does not fail the webhook) and also by `--purge-orphans`. |
| Replay after household erasure | - | The household's events are erased, so the replayed body becomes an orphan with no household link. It never matches a new order (Razorpay order ids are unique) and is purged by age. |
| Second capture on one order | `payment_refunds_one_system_per_payment` | Recorded, a system refund is queued (D5), and the counter `extra_capture` is incremented. |
| Refund call uncertain | `X-Refund-Idempotency` = local refund id | The row is already committed. `--resume` sends the same key and body. A 409 means the earlier request is still processing, so wait and resume. |
| Webhook lost | - | Razorpay redelivers on any non-2xx. Checkout verify covers the normal path, and `--reconcile` covers the rest. |
| Database error | - | 503 (fail closed), and Razorpay redelivers. |

**D11. Retention versus erasure (FOR LEGAL REVIEW).**
- Household erasure deletes `payment_events`, then `payment_refunds`, then `policy_slot_payments`. It needs new `data-lifecycle.js` entries, the `erasure-repository.js` order and a row in `docs/architecture/data-lifecycle.md`.
- Consent revocation does not erase payments. They are a transaction record, not data derived from a document or from consent.
- Indian accounting and tax rules may require transaction records to be kept after erasure. Legal decides before live mode. Test mode keeps erasure, and live keys stay refused (D2).

**D12. Flags and settings (names only).**
- `PAYMENTS_ENABLED`: the routes, the webhook and the upload gate are on only when it is exactly `true`.
- `RAZORPAY_KEY_ID`: must be a test key id (prefix `rzp_test_`).
- `RAZORPAY_KEY_SECRET`.
- `RAZORPAY_WEBHOOK_SECRET`.
- `RAZORPAY_WEBHOOK_SECRET_PREVIOUS`: optional, for rotation.
- `RAZORPAY_API_BASE_URL`: optional, loopback only.
- All six go in `.env.example` with empty values. Secrets are server-only (Fly secrets): never a `NEXT_PUBLIC_` variable, a log line or a fixture.

**D13. Test stub.**
- `tests/support/razorpay-stub.mjs` follows the shape of `tests/support/fss-stub.mjs`. It is an injected `fetchImpl` that records calls and fails on demand (`401`, `500`, `timeout`, `reset-after-send`).
- It serves `POST /v1/orders`, `POST /v1/payments/{id}/refund` (honours `X-Refund-Idempotency` and rejects an over-refund) and `GET /v1/orders/{id}/payments`.
- Helpers:
  - `pay(orderId)` returns `{ paymentId, signature }`;
  - `signedWebhook(event, payload, { eventId })` returns `{ rawBody, headers }`.
- Synthetic secrets look like `stub-secret-not-real`.
- `scripts/razorpay-stub.mjs` serves the same routes as a loopback HTTP server for a stubbed local run.

**D14. BFF contract** (sibling repo `CoverSaath-Frontend`; its files are TBD-read by its builder; the changes are additive).
- `GET slots`, which calls `GET .../policy-slots[?orderId=]`. Answer: `{ enabled, used, allowed, canAdd, pricePaise, currency, order: { orderId, status, paid } | null }`.
  - `order` is null unless an `orderId` is given.
  - An `orderId` that fails `^[A-Za-z0-9_]{1,100}$` answers 400 `PAYMENT_ORDER_ID_INVALID`.
  - An `orderId` the household does not own answers 404 `PAYMENT_ORDER_NOT_FOUND`.
- `POST order` with `{ planId? }`. Answer: 201 or 200 `{ orderId, amountPaise, currency, keyId, planId, reused }`.
  - The BFF schema checks `keyId` against `^rzp_test_[A-Za-z0-9]+$`.
  - It never retries automatically.
- `POST verify` with `{ orderId, paymentId, signature }`. Answer: `{ status, paid, ...slots }`.
  - `paid` is a boolean, no longer the literal `true`.
  - `status` is the D5 enum.
- **After verify fails on the network**, the UI polls `slots?orderId=` (GET, at most 5 times, with backoff) until `order.paid` is true. It never posts a new order on its own.
- **Errors** are passed through as codes. The BFF never receives webhooks and never sees either secret. Its mock adapter simulates the flow with synthetic ids.

**Error codes** (coded and client-safe; provider text never passes through):

| Code | HTTP | Where |
| --- | --- | --- |
| `PAYMENTS_DISABLED` | 503 | Household routes when the flag is off |
| `PAYMENTS_NOT_CONFIGURED` | 503 | Keys missing, or a live key refused |
| `PAYMENT_PLAN_UNKNOWN` | 400 | Create with an unknown `planId` |
| `POLICY_SLOT_AVAILABLE` | 409 | Create while a slot is free |
| `PAYMENT_PROVIDER_UNAVAILABLE` / `PAYMENT_PROVIDER_AUTH` / `PAYMENT_PROVIDER_ERROR` | 502 | Adapter |
| `PAYMENT_FIELDS_REQUIRED` | 400 | Verify without order, payment or signature |
| `PAYMENT_ORDER_ID_INVALID` | 400 | Status `?orderId=` fails the pattern |
| `PAYMENT_ORDER_NOT_FOUND` | 404 | Order not in this household |
| `PAYMENT_SIGNATURE_INVALID` | 400 | Checkout signature wrong, or a different paid payment id |
| `PAYMENT_REQUIRED` | 402 | Upload gate |
| `AUTH_HOUSEHOLD_MISMATCH` | 403 | Existing tenant check |
| `WEBHOOK_SIGNATURE_INVALID` | 401 | Webhook |
| `WEBHOOK_BODY_INVALID` | 400 | Webhook |
| `ROUTE_NOT_FOUND` | 404 | Webhook while off |
| `DATABASE_UNAVAILABLE` | 503 | Existing mapper |
| `REFUND_ORDER_NOT_REFUNDABLE`, `REFUND_AMOUNT_EXCEEDS`, `REFUND_IN_FLIGHT`, `REFUND_NOT_FOUND`, `REFUND_REASON_INVALID` | - | Operator script only (exit code 1) |

## Options considered

1. **Chosen: extend 067 in place. Status is derived from an append-only fact table, and webhook, checkout verify and reconcile share one apply path.** It keeps the current routes, the BFF contract and the erasure path, and it makes event order irrelevant.
2. **Rejected: new generic `payment_orders`, `payments` and `refunds` tables, with 067 backfilled and dropped.** The naming is cleaner, but it costs a period with two tables, a data migration and a rewrite of the BFF and erasure paths, and only one plan exists. Revisit when a second plan exists.
3. **Rejected: an event-driven status column, where each event sets the status, with no fact table.** Out-of-order and duplicate events would need a special case for each pair (`payment.failed` after `order.paid`, `refund.processed` before `payment.captured`), and a replay could not be shown to be harmless.

Smaller rejections:
- **The Razorpay Node SDK:** a new dependency for four calls and one HMAC.
- **Fetching the provider state on every webhook:** it would put a live call and its outage into the webhook path.
- **Sending refunds from inside the webhook transaction:** a provider call inside a database transaction, and the transaction function must have no outside effects (`db.js`).
- **A bootstrap-gated refund route** (D7).

## Consequences

- **Gains:**
  - a payment is recorded even when the browser never calls verify;
  - refunds made in the dashboard reach the slot count;
  - duplicate and replayed webhooks are no-ops;
  - the final state does not depend on the order events arrive in;
  - a second capture is refunded rather than kept;
  - the price changes only through review.
- **Costs:**
  - two new tables, three triggers and a migration that swaps constraints (migration-sensitive);
  - a new unauthenticated route (security-sensitive, needs an independent read-only review);
  - an operator script that needs machine access;
  - the orphan-purge rule;
  - an extra-capture refund that waits for an operator `--drain`.
- **Not verified by this design:**
  - **Real sandbox.** A run against the Razorpay sandbox needs the owner's test keys and the dashboard webhook ("Owner inputs"). Until then, the E2E is proven only against the stub.
  - **Payload paths.** They are confirmed in P5.
- **Follow-ups (not in #204):**
  - live mode (a new ADR plus the legal retention answer);
  - a worker job that drains system refunds automatically;
  - a lock on concurrent uploads in `assertCanAddSchedule` (two simultaneous uploads can both pass the gate, which gives away a slot but never charges twice);
  - self-serve refunds;
  - renaming the table when a second plan exists.

## Changes from the 2026-11-25 draft (CoverSaath-pay1, base 4fc784d)

| # | Draft | Now | Reason |
| --- | --- | --- | --- |
| 1 | ADR 0041 | ADR 0042; the "ADR 0041" comments in 075 and in code are renamed | 0041 is the household cover memory on `main` |
| 2 | Row id `slotpay_<uuid>` (44 characters) used as the order receipt | `sp_` + 32 hex characters (35); refund ids `rf_` + 32 hex | The adapter cuts receipts to 40 characters, so the draft's receipt never matched the row; a cut receipt now throws instead |
| 3 | A second capture only incremented a counter | A system refund is queued (`source = 'system'`, a partial unique index per payment), and `--drain` sends it | Persona: a household must never be double-charged |
| 4 | The refund total counted every processed refund of the order | Only refunds of the paid payment id count | An extra-capture refund must not turn a paid slot into a refunded one |
| 5 | `openOrder` in the status answer, for the BFF poll | `?orderId=` lookup that returns `order` | Once paid, the order is no longer open, so the draft's poll could never see `paid` |
| 6 | `data-purposes.js`, the column audit, the catalog counts, the runner list, the erasure-world seed and the lifecycle doc were not updated | Pinned in P1 and P2 | Those tests fail on any new table or column |
| 7 | Webhook codes thrown wherever convenient | Thrown in the service only | `p1a-error-codes.test.mjs` scans `v1-backend-routes.js` |
| 8 | Metrics "counted" | `payment_webhook_results_total{result}` | Pinned so no builder has to make a design call |
| 9 | The reconcile event id was not specified | `reconcile:<payment_id>:<status>` | Repeating a reconcile must be a no-op |
| 10 | Orphans purged only on webhook calls | Also by `--purge-orphans` | Purging must not depend on webhook traffic |
| 11 | Tasks T1 to T5, with the task file outside the repo | P1 to P9 in `docs/build/payments-tasks.md`, at most 6 files each | Builder contract format |
| 12 | BFF named "Knowvia Frontend", with a file list | `CoverSaath-Frontend`, files TBD-read | That repo was not read for this ADR |

**Reused from the draft as-is:**
- D1 to D4, the D5 state table, D6, D8 and D11 to D13;
- the remaining parts of migration 075, apart from the three statement changes (P1);
- the draft repository methods, apart from the id format and the refund scope (P2);
- the draft's `payment-plans.js`;
- the draft's repository tests, extended in P2.

**Migration 075 statement changes from the draft file:**
1. The comments say ADR 0042.
2. The check on `payment_refunds.source` becomes `source IN ('operator', 'provider', 'system')`.
3. A new named check `payment_refunds_system_reason`: `CHECK (source <> 'system' OR reason_code = 'duplicate_payment')`.
4. A new index `CREATE UNIQUE INDEX IF NOT EXISTS payment_refunds_one_system_per_payment ON public.payment_refunds (payment_id) WHERE source = 'system'`.

Every other statement is unchanged.

## Owner inputs (names only, no values)

Needed for the test-mode E2E against the real Razorpay sandbox:

- **Fly secrets on `knowvia-api`:** `RAZORPAY_KEY_ID` (a test key id), `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET`. `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` is optional, only during a rotation.
- **Fly settings (not secret):**
  - `PAYMENTS_ENABLED` set to `true`;
  - `PUBLIC_HOSTS` must include the public API hostname that Razorpay calls.
- **Razorpay test dashboard:**
  - the webhook URL `https://<public API host>/api/v1/payments/razorpay/webhook`;
  - the seven events from D3;
  - the same secret as `RAZORPAY_WEBHOOK_SECRET`;
  - automatic capture on.
- **The BFF** needs no Razorpay secret: the public key id comes from the backend's create-order answer. To be confirmed when the BFF builder reads that repo.

## Owner decisions (carried over from 2026-11-25; owner to confirm)

1. **Price.** `policy_slot` = 19900 paise (Rs 199), from the draft's `payment-plans.js` and the 067 comment.
2. **A full refund removes the slot.** Uploaded schedules stay, and only new uploads are blocked.
3. **Refunds only through the Razorpay dashboard or the server script** in M1.
4. **Payment rows are erased with the household** in test mode. Live mode waits for legal (D11).

## Task split

Detail, pinned names, test cases and verify commands: `docs/build/payments-tasks.md`.

- [ ] P1 Migration 075 and schema registries | backend/persistence | `migrations/075_payment_events_refunds.sql`, `schema-expectations.js`, `data-purposes.js`, 3 catalog tests | sonnet
- [ ] P2 Repository, erasure and lifecycle | backend/repositories | `policy-slot-repository.js`, `erasure-repository.js`, `data-lifecycle.js`, lifecycle doc, erasure-world, repository test | sonnet
- [ ] P3 Razorpay adapter and stub | integrations/razorpay | `razorpay/index.js`, stub (tests and scripts), adapter test, `.env.example` | sonnet
- [ ] P4 Pure state derivation | backend/services | `payment-state.js`, its test | sonnet
- [ ] P5 Apply path, webhook route and metric | backend/services and server | `payment-apply.js`, `payment-webhook-service.js`, `v1-backend-routes.js`, `backend-services.js`, `server-metrics.js`, webhook test | sonnet
- [ ] P6 Idempotent create, verify through apply, status lookup, plan catalogue | backend/services and routes | `payment-plans.js`, `policy-slot-service.js`, `policy-slot-routes.js`, 2 tests | sonnet
- [ ] P7 Refund, drain, reconcile and purge script | backend/services and scripts | `payment-refund-service.js`, `scripts/payments-refund.mjs`, 2 tests | sonnet
- [ ] P8 Runbook and state docs | docs | `docs/runbooks/payments-test-mode.md`, `docs/iterations/LATEST.md` | sonnet
- [ ] P9 BFF counterpart | CoverSaath-Frontend | TBD-read | sonnet
