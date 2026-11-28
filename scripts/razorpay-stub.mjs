// Local stand-in for the Razorpay test-mode API (loopback only), for a stubbed local run of payments with no live key and no network.
// It serves POST /v1/orders and GET /v1/orders/{id}/payments through tests/support/razorpay-stub.mjs. Point the app at it with
// RAZORPAY_API_BASE_URL=http://127.0.0.1:<port>. Secrets are synthetic defaults unless RAZORPAY_KEY_SECRET is set to match the app.
// Usage: node scripts/razorpay-stub.mjs --port 4317
import http from 'node:http';
import { createRazorpayStub } from '../tests/support/razorpay-stub.mjs';

const portIndex = process.argv.indexOf('--port');
const port = Number(process.argv[portIndex + 1]);
if (portIndex < 0 || !Number.isInteger(port) || port < 1024 || port > 65535) {
  console.error('Usage: node scripts/razorpay-stub.mjs --port <1024-65535>');
  process.exit(2);
}

const stub = createRazorpayStub({
  keySecret: process.env.RAZORPAY_KEY_SECRET || 'stub-secret-not-real',
  webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || 'stub-webhook-not-real',
});

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', async () => {
    const body = Buffer.concat(chunks).toString('utf8');
    const reply = await stub.fetchImpl(`http://127.0.0.1:${port}${req.url}`, {
      method: req.method,
      headers: { authorization: req.headers.authorization },
      body: body || undefined,
    });
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(await reply.text());
  });
});

server.listen(port, '127.0.0.1', () => console.log(`razorpay stub listening on 127.0.0.1:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
