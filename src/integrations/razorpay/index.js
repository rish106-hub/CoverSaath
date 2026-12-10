import { createHmac, timingSafeEqual } from 'node:crypto';

// Razorpay adapter. Test mode is the default: only a test key id configures the client, and the base URL can only move to a loopback
// stub, so the key secret can never be sent off-site. Live mode needs RAZORPAY_MODE=live (exact, lower case), a live key id, a key secret,
// a webhook secret and no base URL override; it always talks to the fixed Razorpay API host. Any doubt leaves the adapter unconfigured.
// Operations (fetch only, no SDK, HTTP Basic auth with key id : key secret):
//   createOrder          POST {base}/v1/orders                       timeout 10 s, no retry (a retried POST could mint a second order)
//   fetchOrderPayments   GET  {base}/v1/orders/{id}/payments         timeout 10 s, 2 retries (read-only)
//   verifyCheckoutSignature  HMAC-SHA256 of "<order_id>|<payment_id>" under the key secret (verifySignature is an alias)
//   verifyWebhookSignature   HMAC-SHA256 over the raw body Buffer under the webhook secret, then the previous one (rotation)
// Docs read on 2026-11-27 (both fetched with curl, both agree with the adapter):
//   https://razorpay.com/docs/api/orders/fetch-payments/   GET /v1/orders/{id}/payments, collection { entity, count, items[] }, items hold id, amount, currency, status
//   https://razorpay.com/docs/webhooks/validate-test/      X-Razorpay-Signature = HMAC SHA256 hex, webhook secret as key, raw request body as message; use the old secret while rotating
// Every provider response is cut down to an allowlist: payment items carry email, contact, vpa, card and bank fields that must never reach a
// caller. The adapter never logs, and no error message holds a secret or provider text. There is no refund operation (Amendment A4).
const DEFAULT_BASE_URL = 'https://api.razorpay.com';
const LOOPBACK_BASE_URL = /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/;
const TEST_KEY_ID = /^rzp_test_[A-Za-z0-9]+$/;
const LIVE_KEY_ID = /^rzp_live_[A-Za-z0-9]+$/;
const LIVE_KEY_PREFIX = 'rzp_live_';
const TIMEOUT_MS = 10_000;
const FETCH_PAYMENTS_RETRIES = 2;
const MAX_RECEIPT_LENGTH = 40;
const MAX_PAYMENT_ITEMS = 100;
const ID = /^[A-Za-z0-9_]{1,100}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const CURRENCY = /^[A-Z]{3}$/;
const PAYMENT_STATUSES = new Set(['created', 'authorized', 'captured', 'refunded', 'failed']);
const coded = (code, message, statusCode) => Object.assign(new Error(message), { code, statusCode });
const text = value => String(value ?? '').trim();

// Exact match on purpose: "LIVE" or " live " must fall back to test mode, which refuses live keys.
const resolveMode = env => (env.RAZORPAY_MODE === 'live' ? 'live' : 'test');

// Why a config cannot be used, as a fixed string only (never a key, secret or URL), so an operator can tell a typo from a mode mismatch.
function diagnoseConfig(env) {
  const mode = resolveMode(env);
  const keyId = text(env.RAZORPAY_KEY_ID);
  if (mode === 'live') {
    if (TEST_KEY_ID.test(keyId)) return 'test_key_in_live_mode';
    if (!LIVE_KEY_ID.test(keyId)) return 'missing_key';
  } else {
    if (keyId.startsWith(LIVE_KEY_PREFIX)) return 'live_key_in_test_mode';
    if (!TEST_KEY_ID.test(keyId)) return 'missing_key';
  }
  if (!text(env.RAZORPAY_KEY_SECRET)) return 'missing_secret';
  if (mode === 'live' && !text(env.RAZORPAY_WEBHOOK_SECRET)) return 'missing_webhook_secret';
  // Live: no base URL override at all, so a mis-set variable can never redirect the live key secret.
  const requestedBaseUrl = text(env.RAZORPAY_API_BASE_URL);
  if (requestedBaseUrl && (mode === 'live' || !LOOPBACK_BASE_URL.test(requestedBaseUrl))) return 'base_url_override';
  return null;
}

export function readRazorpayConfig(env = process.env) {
  if (diagnoseConfig(env) !== null) return null;
  const mode = resolveMode(env);
  return Object.freeze({
    mode,
    keyId: text(env.RAZORPAY_KEY_ID),
    keySecret: text(env.RAZORPAY_KEY_SECRET),
    baseUrl: mode === 'live' ? DEFAULT_BASE_URL : text(env.RAZORPAY_API_BASE_URL) || DEFAULT_BASE_URL,
    webhookSecret: text(env.RAZORPAY_WEBHOOK_SECRET) || null,
    webhookSecretPrevious: text(env.RAZORPAY_WEBHOOK_SECRET_PREVIOUS) || null,
  });
}

export function createRazorpayClient({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const config = readRazorpayConfig(env);
  const liveKeyRefused = resolveMode(env) !== 'live' && text(env.RAZORPAY_KEY_ID).startsWith(LIVE_KEY_PREFIX);
  const requireConfig = () => {
    if (!config) throw coded('PAYMENTS_NOT_CONFIGURED', 'Payments are not configured.', 503);
  };
  const authorization = () => `Basic ${Buffer.from(`${config.keyId}:${config.keySecret}`).toString('base64')}`;
  const hmacMatches = (secret, message, signature) => {
    const expected = createHmac('sha256', secret).update(message).digest();
    return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
  };

  // One request, mapped to coded errors. Provider text is dropped: only the status class decides the code.
  const send = async (path, init) => {
    let res;
    try {
      res = await fetchImpl(`${config.baseUrl}${path}`, {
        ...init,
        headers: { ...init.headers, authorization: authorization() },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw Object.assign(coded('PAYMENT_PROVIDER_UNAVAILABLE', 'The payment service did not answer. Try again.', 502), { retryable: true });
    }
    if (res.status === 401) throw coded('PAYMENT_PROVIDER_AUTH', 'The payment service refused our credentials.', 502);
    if (!res.ok) throw Object.assign(coded('PAYMENT_PROVIDER_ERROR', 'The payment service could not complete the request.', 502), { retryable: res.status >= 500 });
    return res.json().catch(() => null);
  };

  const verifyCheckoutSignature = ({ orderId, paymentId, signature } = {}) => {
    requireConfig();
    if (![orderId, paymentId].every(v => typeof v === 'string' && ID.test(v)) || typeof signature !== 'string' || !HEX_SHA256.test(signature)) return false;
    return hmacMatches(config.keySecret, `${orderId}|${paymentId}`, signature);
  };

  return Object.freeze({
    configured: config !== null,
    liveKeyRefused,
    mode: config?.mode ?? 'test',
    notConfiguredReason: config ? null : diagnoseConfig(env),
    keyId: config?.keyId ?? null,
    async createOrder({ amountPaise, receipt } = {}) {
      requireConfig();
      if (!Number.isInteger(amountPaise) || amountPaise < 100) throw coded('PAYMENT_AMOUNT_INVALID', 'The amount must be at least 100 paise.', 400);
      // A cut receipt would no longer match the local order row id, so a long one is refused instead of truncated.
      if (typeof receipt !== 'string' || receipt.length === 0 || receipt.length > MAX_RECEIPT_LENGTH) {
        throw coded('PAYMENT_PROVIDER_ERROR', 'The order receipt is not valid.', 500);
      }
      const body = await send('/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt }),
      });
      if (!body || !ID.test(String(body.id ?? '')) || body.amount !== amountPaise || body.currency !== 'INR') {
        throw coded('PAYMENT_PROVIDER_ERROR', 'The payment service answered in an unexpected shape.', 502);
      }
      return { orderId: body.id, amountPaise: body.amount, currency: body.currency };
    },
    verifyCheckoutSignature,
    verifySignature: verifyCheckoutSignature,
    // Never throws: a webhook with a bad signature is an expected input, and the caller maps false to 401.
    verifyWebhookSignature({ rawBody, signature } = {}) {
      try {
        if (!config || !Buffer.isBuffer(rawBody) || typeof signature !== 'string' || !HEX_SHA256.test(signature)) return false;
        let matched = false;
        for (const secret of [config.webhookSecret, config.webhookSecretPrevious]) {
          if (secret && hmacMatches(secret, rawBody, signature)) matched = true;
        }
        return matched;
      } catch {
        return false;
      }
    },
    async fetchOrderPayments({ orderId } = {}) {
      requireConfig();
      if (typeof orderId !== 'string' || !ID.test(orderId)) throw coded('PAYMENT_PROVIDER_ERROR', 'The order id is not valid.', 500);
      let body;
      for (let attempt = 0; ; attempt += 1) {
        try {
          body = await send(`/v1/orders/${orderId}/payments`, { method: 'GET', headers: {} });
          break;
        } catch (error) {
          if (!error.retryable || attempt >= FETCH_PAYMENTS_RETRIES) throw error;
        }
      }
      if (!body || !Array.isArray(body.items) || body.items.length > MAX_PAYMENT_ITEMS) {
        throw coded('PAYMENT_PROVIDER_ERROR', 'The payment service answered in an unexpected shape.', 502);
      }
      return body.items.map(item => {
        const valid = item && ID.test(String(item.id ?? '')) && Number.isInteger(item.amount) && item.amount >= 0
          && CURRENCY.test(String(item.currency ?? '')) && PAYMENT_STATUSES.has(item.status)
          && (item.order_id === undefined || item.order_id === orderId);
        if (!valid) throw coded('PAYMENT_PROVIDER_ERROR', 'The payment service answered in an unexpected shape.', 502);
        return { paymentId: item.id, status: item.status, amountPaise: item.amount, currency: item.currency };
      });
    },
  });
}
