# Payments test mode (Razorpay, Rs 199)

This runbook is for the owner and a future operator. It covers how to set up, run, rotate and roll back test-mode payments for the Rs 199 policy slot. Test mode only: no live key is ever used, and the backend refuses a live key.

This file holds names only. Never write a key id, a secret or a webhook secret in this file, in a commit, in a chat message or in a log.

FOR LEGAL REVIEW: the price wording (Rs 199, 19900 paise, one policy slot) and the refund and dispute wording below. Neither is final.

## Refunds

CoverSaath never starts a refund: there is no refund route, no refund call to Razorpay and no refund mode in any script. If a user asks for money back, send the case to the owner. FOR LEGAL REVIEW.

If the owner or Razorpay refunds a payment anyway (for example from the Razorpay dashboard), CoverSaath records it from the signed webhook (`refund.processed`) and does not undo it:

- a refund of the full amount marks the order `refunded` and the household loses that slot;
- a partial refund keeps the order `paid` and the slot, and records the refunded amount;
- an automatic refund of a payment that was never captured is recorded as a fact and changes nothing.

Because of this, never use the Razorpay dashboard to refund a household that should keep its slot.

## Disputes

When a customer disputes a payment, Razorpay sends `payment.dispute.*` webhooks. CoverSaath records them and never responds to a dispute itself.

- An opened dispute (`created`, `under_review`, `action_required`) removes the slot from the household's count while it is open. If the dispute is won, the slot counts again.
- A lost dispute marks the order `charged_back` and the slot is gone for good.
- A dispute closed without a lost outcome is recorded and the slot is kept.
- Each dispute id settles on its own (lost, then won, then closed, then open); the payment then takes any lost, else any still open, else won, else closed. So a second open dispute keeps the slot out even after the first was won.
- A dispute status CoverSaath does not recognise is stored as a fact and never changes slot counting, except that the `lost`, `won` and `closed` events decide their own outcome.
- A dispute body without a payment entity is matched to its order by payment id; if no order is known the answer is `orphan` and nothing is stored.
- Alert `CoverSaathPaymentDispute` pages when a dispute is opened or lost (`payment_reversals_total{kind="dispute_open"|"dispute_lost"}`). A person must answer the dispute in the Razorpay dashboard (Payments, Disputes) with the evidence before the deadline shown there. CoverSaath never stores dispute evidence.

## Owner inputs

Needed for the test-mode run against the real Razorpay sandbox. The stubbed local run needs none of these.

- **Secrets on the hosted backend (AWS, migration in progress):**
  - `RAZORPAY_KEY_ID` (a test key id);
  - `RAZORPAY_KEY_SECRET`;
  - `RAZORPAY_WEBHOOK_SECRET`;
  - optional, only during a rotation: `RAZORPAY_WEBHOOK_SECRET_PREVIOUS`.
- **Settings on the hosted backend (not secret):**
  - `PAYMENTS_ENABLED` set to `true`;
  - `PUBLIC_HOSTS` must include the public API hostname that Razorpay calls.
- **Razorpay test dashboard:**
  - webhook URL `https://<public API host>/api/v1/payments/razorpay/webhook`;
  - events `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`;
  - the secret equal to `RAZORPAY_WEBHOOK_SECRET`;
  - automatic capture on.
- **BFF (the app server):** no Razorpay secret. The public key id comes from the backend.

## Razorpay test dashboard setup

1. Sign in to the Razorpay dashboard and switch it to Test Mode.
2. Create a test API key. Copy the key id and the key secret straight into the hosted backend's secret store. Do not paste them anywhere else.
3. Open the webhook settings and add a webhook with the URL `https://<public API host>/api/v1/payments/razorpay/webhook`.
4. Subscribe to exactly four events: `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`.
5. Choose a long random webhook secret. Enter it in the dashboard and set the same value as `RAZORPAY_WEBHOOK_SECRET` on the backend.
6. In the payment settings, turn automatic capture on. Without automatic capture a payment stays authorized; checkout verify still marks the order paid, and the reconcile run reports it under `unconfirmed_paid` until Razorpay captures it.

## Stubbed local run

No live key and no network. The stub stands in for the Razorpay API on loopback only.

1. Start the stub in one terminal:
   `node scripts/razorpay-stub.mjs --port 4317`
2. Start the backend in another terminal with these settings (set them in your own `.env.local`; do not commit it):
   - `PAYMENTS_ENABLED=true`
   - `RAZORPAY_API_BASE_URL=http://127.0.0.1:4317`
   - `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET`: the stub uses synthetic defaults (`stub-secret-not-real`, `stub-webhook-not-real`) unless you set the same values for both processes.
3. Run the backend with `npm run dev`.
4. Stop the stub with Ctrl+C when done. It leaves nothing behind.

`RAZORPAY_API_BASE_URL` accepts only a loopback address. Any other value is refused, so the key secret can never be sent to another host.

## Sandbox run on the hosted backend

The backend host is moving from the old host to AWS, and the migration is in progress. Once it lands, the host is AWS. Use the hosted backend's own deploy and secret tools for the steps below; this runbook gives no host-specific commands.

1. Set these secrets on the hosted backend (names only):
   - `RAZORPAY_KEY_ID` (a test key id);
   - `RAZORPAY_KEY_SECRET`;
   - `RAZORPAY_WEBHOOK_SECRET`.
2. Set these settings: `PAYMENTS_ENABLED=true`, and `PUBLIC_HOSTS` including the public API hostname.
3. Make sure migration 075 is applied (`npm run db:init` against the hosted database). A deploy does not run migrations by itself.
4. Check that the webhook path `/api/v1/payments/razorpay/webhook` answers on the public host. With a wrong signature it must answer 4xx, not 404. A 404 means `PAYMENTS_ENABLED` is not `true` or the webhook secret is missing.
5. In the app, with a synthetic household, create an order, pay with a Razorpay test card from the Razorpay test-card list, and confirm the slot shows paid.
6. In the Razorpay dashboard, open the webhook delivery log and confirm the four events were delivered with status 200.
7. Run the reconcile command below once. A clean run applies nothing new.

## Reconcile and purge

Operator commands. Shell access to the machine is the privilege; there is no HTTP route. Run one mode per run. Each prints one JSON line `{ ok, mode, code?, counts }` and never prints a provider id or a secret.

Reconcile unpaid orders (superseded ones too) and orders paid by checkout verify alone. The counts include `extra_capture` (a second captured payment on a paid order) and `unconfirmed_paid` (paid by verify, not yet captured at Razorpay). This recovers a payment whose webhook and checkout verify were both lost. A second run adds nothing. Reconcile looks at orders from the last 7 days only, newest first; an older charged order without a slot must be checked by hand in the Razorpay dashboard.

```sh
node --env-file-if-exists=.env.local scripts/payments-reconcile.mjs --reconcile [--limit <n>]
```

Purge payment facts that never matched an order and are older than 30 days:

```sh
node --env-file-if-exists=.env.local scripts/payments-reconcile.mjs --purge-orphans [--limit <n>]
```

- The purge also runs after every webhook. Operators must additionally schedule `node --env-file-if-exists=.env.local scripts/payments-reconcile.mjs --purge-orphans` daily (cron or the host scheduler), so orphans are purged when no webhook arrives.
- `--limit <n>` caps both modes. Default 20, at most 100.
- `--reconcile` needs `DATABASE_URL`, `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. `--purge-orphans` needs `DATABASE_URL` only.
- Exit codes: 0 ok, 1 coded refusal or failure (for example `PAYMENTS_NOT_CONFIGURED`), 2 usage error.
- There is no refund mode: reconcile only reads captures and never records refunds or disputes (those arrive by webhook).

An extra capture seen live (checkout verify or webhook) also raises `payment_extra_captures_total{source}` on `GET /api/v1/metrics` and logs `payment_extra_capture` with ids only ([alerts](alerts.md)).

Order create holds one database connection while it waits for another tap's Razorpay create on the same household (lock wait at most 15 s). The pool is 10 per process, so watch `db_pool_waiting_clients` before real traffic and raise the pool only if the database has room.

## Webhook secret rotation

Rotate when the secret may have leaked, or on a schedule. The backend accepts the current secret first and then the previous one, so no delivery is lost during the swap.

1. Choose a new random secret.
2. On the hosted backend, set `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` to the old secret value, and set `RAZORPAY_WEBHOOK_SECRET` to the new value. Redeploy or restart so both are read.
3. In the Razorpay dashboard, change the webhook secret to the new value.
4. Wait until the delivery log shows new deliveries with status 200 (allow at least one hour, so retries signed with the old secret are also accepted).
5. Remove `RAZORPAY_WEBHOOK_SECRET_PREVIOUS` from the hosted backend and redeploy or restart.
6. Confirm one more delivery succeeds.

If deliveries fail with a bad signature after step 3, put the old secret back in the dashboard and check that step 2 reached the running backend.

## Rollback

Fast rollback, no data change: unset `PAYMENTS_ENABLED` (or set it to anything other than exactly `true`) and restart. Then:

- the payment routes answer 503 `PAYMENTS_DISABLED`;
- the webhook answers 404;
- the upload gate stops asking for payment.

Existing payment rows stay in place. To start again, set `PAYMENTS_ENABLED=true` and restart.

Destructive rollback: the header of `src/backend/database/postgres/migrations/075_payment_events.sql` lists statements that drop the payment tables and columns. Use them only on a project that holds synthetic data only (test mode). Never run them where a real household has paid.

After a rollback, remove the webhook in the Razorpay test dashboard, or let it fail until the flag is back on.

## Failure codes

| Code | Status | Meaning |
|---|---|---|
| `PAYMENTS_DISABLED` | 503 | `PAYMENTS_ENABLED` is not `true` |
| `PAYMENTS_NOT_CONFIGURED` | 503 | Keys missing, or a live key was refused |
| `PAYMENT_REQUIRED` | 402 | Upload needs a paid slot |
| `DATABASE_UNAVAILABLE` | 503 | Database error; Razorpay redelivers the webhook |
| `WEBHOOK_BODY_INVALID` | 400 | A signed webhook body failed validation and nothing was stored. Alert `CoverSaathPaymentWebhookBodyInvalid` pages on any. Check the event in the Razorpay dashboard (Webhooks, event log) and compare its shape with the payload paths in `payment-webhook-service.js`. |

## Live mode

Live mode is off unless all of these are set on the backend (Fly secrets, never committed):

- `RAZORPAY_MODE=live` (exact, lower case; any other value means test mode)
- `RAZORPAY_KEY_ID` (a `rzp_live_` key id)
- `RAZORPAY_KEY_SECRET`
- `RAZORPAY_WEBHOOK_SECRET`

`RAZORPAY_API_BASE_URL` must be unset: live mode always uses `https://api.razorpay.com` and the adapter stays unconfigured (503 `PAYMENTS_NOT_CONFIGURED`) if the override is present. The Razorpay live webhook must point at the production backend webhook route. In test mode a live key is still refused.

Before going live, the API must connect to the database as the `knowvia_runtime` role (see `db-roles.md`). Refund and dispute facts and the other payment records are append-only only for that role; a superuser connection can rewrite them.
