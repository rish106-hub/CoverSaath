// Local FSS stand-in for ONE real product at a time: HDFC ERGO my Optima Secure V08 (UIN HDFHLIP26058V082526) by default; FSS_UIN and
// FSS_PRODUCT_ALIASES point it at another product's pack directory for the per-product offline run. Unlike fss-stub.mjs (synthetic Zephyr)
// the pack it serves was built by the real insurance-data-api code (assemblePack: profileFacts + buildPack) from the public wording PDF and the
// FSS golden facts. The pack route returns the pack.json bytes UNTOUCHED. Local use only; no personal data.
//
// Usage:  FSS_V08_DIR=<dir with pack.json, pack-entries.json[, layer-v1.clean.json]> FSS_LOCAL_API_KEY=<key> \
//         FSS_NOTICE_URL=http://127.0.0.1:8787/api/v1/fss/notices FSS_NOTICE_SECRET=<16+ chars, same as the backend's> \
//         node scripts/live-run/fss-v08-server.mjs [port]
// Env:  FSS_V08_DIR        files directory (default: the fss-pack scratch dir)
//       FSS_UIN            the product's UIN the pack belongs to (default HDFHLIP26058V082526)
//       FSS_PRODUCT_ALIASES  comma-separated extra product names a handoff may use (default "Optima Secure,my:Optima Secure")
//       FSS_LOCAL_API_KEY  bearer the server requires (unset: any non-empty bearer is accepted)
//       FSS_NOTICE_URL     where a signed handoff notice is POSTed when a handoff turns final (unset: no notice; the backend's poll is the fallback)
//       FSS_NOTICE_SECRET  HMAC secret, 16+ chars (the backend's FSS notice secret; see src/backend/services/fss-handoff-service.js)
//       FSS_RESOLVE_DELAY_MS  accepted -> final delay (default 300)
// Routes (all bearer-guarded): GET /v1/insurers, /v1/insurers/resolve, /v1/products (uin|insurer_id|q, registry paging), /v1/products/search,
//   /v1/products/{id}, /v1/products/{id}/versions, /v1/versions/{id}/facts, /v1/network-hospitals/export, /v1/products/by-uin/{uin}/export,
//   /v1/products/by-uin/{uin}/pack, POST /v1/handoffs, GET /v1/handoffs/{id}, GET /v1/handoffs/{id}/pack.
import http from 'node:http';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const dir = process.env.FSS_V08_DIR;
if (!dir) { console.error('Set FSS_V08_DIR to the pack directory (e.g. <evaldata>/v08/fss-pack).'); process.exit(2); }
const port = Number(process.argv[2] ?? process.env.PORT ?? 3998);
const apiKey = process.env.FSS_LOCAL_API_KEY || '';
const noticeUrl = process.env.FSS_NOTICE_URL || '';
const noticeSecret = process.env.FSS_NOTICE_SECRET || '';
// Clamped so a stray env value cannot park a timer for days (CodeQL js/resource-exhaustion).
const resolveDelayMs = Math.min(Math.max(Number(process.env.FSS_RESOLVE_DELAY_MS ?? 300) || 0, 0), 60_000);
if (noticeUrl && noticeSecret.length < 16) { console.error('FSS_NOTICE_SECRET must be 16+ characters when FSS_NOTICE_URL is set'); process.exit(2); }
// Local stand-in only: the notice may go to a loopback backend and nowhere else (CodeQL js/request-forgery).
if (noticeUrl) {
  let target; try { target = new URL(noticeUrl); } catch { console.error('FSS_NOTICE_URL is not a valid URL'); process.exit(2); }
  if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) { console.error('FSS_NOTICE_URL must be http on a loopback host'); process.exit(2); }
}

const UIN = (process.env.FSS_UIN ?? 'HDFHLIP26058V082526').trim().toUpperCase();
const packBytes = readFileSync(path.join(dir, 'pack.json')); // served as is
const pack = JSON.parse(packBytes.toString('utf8'));
const entries = JSON.parse(readFileSync(path.join(dir, 'pack-entries.json'), 'utf8'));
const layerFile = path.join(dir, 'layer-v1.clean.json');
const layer = existsSync(layerFile) ? JSON.parse(readFileSync(layerFile, 'utf8')) : { pages: [] };
const product = entries.product;
const versionId = pack.version.version_id;
const insurer = { id: product.insurer_id, canonical_name: pack.product.insurer_name, aliases: ['HDFC ERGO', 'HDFC ERGO General Insurance', 'HDFC Ergo General Insurance Company Limited'] };
const productAliases = (process.env.FSS_PRODUCT_ALIASES ?? 'Optima Secure,my:Optima Secure').split(',').map(x => x.trim()).filter(Boolean);

const norm = s => String(s ?? '').toLowerCase().replace(/\b(general insurance company|general insurance|insurance company|company|limited|ltd)\b/g, ' ').replace(/[^a-z0-9]+/g, '');
const normUin = s => String(s ?? '').toUpperCase().replace(/[\s/._-]/g, '');
const insurerMatches = name => [insurer.canonical_name, ...insurer.aliases].some(a => norm(a) === norm(name));
const productMatches = name => [pack.product.product_name, ...productAliases].some(a => norm(a) === norm(name));
const productRow = () => ({ ...product });
const sha = s => createHash('sha256').update(s).digest('hex');

// ---- handoffs (in memory) ----
const handoffs = new Map(); // id -> { handoff_id, request_id, state, version_id, reason, body }
const byRequest = new Map();
function decide(body) {
  if (!insurerMatches(body.insurer_name)) return { state: 'no_match', reason: 'insurer_unknown' };
  if (body.uin !== undefined && normUin(body.uin) !== UIN) return { state: 'needs_review', reason: 'uin_insurer_mismatch' };
  if (!productMatches(body.product_name)) return { state: 'no_match', reason: 'product_unknown' };
  return { state: 'matched', reason: null };
}
async function sendNotice(h) {
  if (!noticeUrl) return;
  // Contract: docs/reference/contracts/fss-handoff-v1.md. No UIN, name, reason or fact in the notice.
  const raw = JSON.stringify({ handoff_id: h.handoff_id, request_id: h.request_id, state: h.state, version_id: h.version_id });
  const t = Date.now();
  const mac = createHmac('sha256', noticeSecret).update(`${t}.${raw}`).digest('hex');
  try {
    const res = await fetch(noticeUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fss-signature': `t=${t},v1=${mac}`, 'idempotency-key': h.handoff_id }, body: raw });
    console.log('notice ->', res.status, h.handoff_id, h.state);
  } catch (error) { console.log('notice failed', error?.cause?.code ?? error?.message); }
}
const handoffView = (h, withReason) => ({ handoff_id: h.handoff_id, request_id: h.request_id, state: h.state, version_id: h.version_id, ...(withReason ? { reason: h.reason } : {}) });

// ---- helpers ----
// Handoff bodies are a few hundred bytes; anything over 64 KiB is refused instead of buffered.
const MAX_BODY_BYTES = 64 * 1024;
const readBody = req => new Promise((resolve, reject) => {
  const c = []; let size = 0;
  req.on('data', d => { size += d.length; if (size > MAX_BODY_BYTES) { req.destroy(); reject(Object.assign(new Error('body too large'), { code: 'body_too_large' })); } else c.push(d); });
  req.on('end', () => resolve(Buffer.concat(c))); req.on('error', reject);
});
const err = (res, status, code) => json(res, status, { error: { code, message: code } });
const json = (res, status, body, extra = {}) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra }); res.end(JSON.stringify(body)); };

function exportBody() {
  const doc = pack.documents[0];
  const tablesByPage = new Map(layer.pages.map(p => [p.page_number, p.tables ?? []]));
  return {
    export_version: pack.pack_version,
    product: { ...pack.product },
    documents: [{
      document_id: doc.document_id, version_id: versionId, wording_version: pack.version.wording_version, sha256: doc.sha256, media_type: 'application/pdf', source_observed_at: '2026-11-14T00:00:00.000Z', synthetic: false,
      source_pages: doc.pages.map(p => {
        const tables = tablesByPage.get(p.page_number) ?? [];
        return { page_number: p.page_number, text: p.text, content_sha256: p.page_sha256, parser_version: 'pdfplumber-extract.py-v1', extraction_status: 'extracted', tables_json: JSON.stringify(tables).length <= 100_000 ? tables : [] };
      }),
    }],
  };
}
const exportCache = exportBody();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  console.log(req.method, p);
  const auth = String(req.headers.authorization ?? '');
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token || (apiKey && token !== apiKey)) return err(res, 401, 'unauthorized');
  try {
    if (req.method === 'POST' && p === '/v1/handoffs') {
      const raw = (await readBody(req)).toString('utf8');
      let body; try { body = JSON.parse(raw); } catch { return err(res, 400, 'invalid_json'); }
      const allowed = new Set(['request_id', 'insurer_name', 'product_name', 'uin']);
      if (!body || typeof body !== 'object' || Object.keys(body).some(k => !allowed.has(k)) || typeof body.request_id !== 'string' || typeof body.insurer_name !== 'string' || typeof body.product_name !== 'string') return err(res, 400, 'invalid_request');
      if (req.headers['idempotency-key'] !== body.request_id) return err(res, 400, 'idempotency_key_mismatch');
      const known = byRequest.get(body.request_id);
      if (known) {
        if (JSON.stringify(known.body) !== JSON.stringify(body)) return err(res, 409, 'idempotency_conflict');
        return json(res, 200, handoffView(known, false));
      }
      const h = { handoff_id: `h-${sha(body.request_id).slice(0, 24)}`, request_id: body.request_id, state: 'accepted', version_id: null, reason: null, body };
      handoffs.set(h.handoff_id, h); byRequest.set(h.request_id, h);
      setTimeout(() => {
        const d = decide(body);
        h.state = d.state; h.reason = d.reason; h.version_id = d.state === 'matched' ? versionId : null;
        sendNotice(h);
      }, resolveDelayMs);
      return json(res, 202, handoffView(h, false));
    }
    if (req.method !== 'GET') return err(res, 405, 'method_not_allowed');
    let m;
    if ((m = /^\/v1\/handoffs\/([^/]+)(\/pack)?$/.exec(p))) {
      const h = handoffs.get(decodeURIComponent(m[1]));
      if (!h) return err(res, 404, 'not_found');
      if (!m[2]) return json(res, 200, handoffView(h, true));
      if (h.state !== 'matched') return err(res, 409, 'handoff_not_matched');
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', etag: `"${pack.pack_version}"` });
      return res.end(packBytes);
    }
    if (p === '/v1/insurers') return json(res, 200, { data: [insurer], next_cursor: null });
    if (p === '/v1/insurers/resolve') return json(res, 200, insurerMatches(url.searchParams.get('q')) ? { status: 'resolved', insurer } : { status: 'unmatched', insurer: null });
    if (p === '/v1/products') {
      const uin = url.searchParams.get('uin'); const q = url.searchParams.get('q'); const ins = url.searchParams.get('insurer_id');
      let rows = [productRow()];
      if (uin) rows = normUin(uin) === UIN ? rows : [];
      if (q) rows = productMatches(q) ? rows : [];
      if (ins) rows = ins === insurer.id ? rows : [];
      return json(res, 200, { data: rows, next_cursor: null });
    }
    if (p === '/v1/products/search') {
      const q = url.searchParams.get('q') ?? ''; const ins = url.searchParams.get('insurer');
      const hit = (norm(pack.product.product_name).includes(norm(q)) || norm(q).includes(norm(pack.product.product_name)) || productMatches(q)) && (!ins || insurerMatches(ins));
      return json(res, 200, { data: hit ? [{ product_id: product.product_id, product_name: product.product_name, insurer_id: insurer.id, insurer_name: insurer.canonical_name, line_of_business: 'health', uin_raw: UIN }] : [] });
    }
    if ((m = /^\/v1\/products\/by-uin\/([^/]+)\/(export|pack)$/.exec(p))) {
      if (normUin(decodeURIComponent(m[1])) !== UIN) return err(res, 404, 'not_found');
      if (m[2] === 'export') return json(res, 200, exportCache, { etag: `"${pack.pack_version}"` });
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', etag: `"${pack.pack_version}"` }); return res.end(packBytes);
    }
    if ((m = /^\/v1\/products\/([^/]+)\/versions$/.exec(p))) return decodeURIComponent(m[1]) === product.product_id ? json(res, 200, entries.entries.find(e => e.endpoint === 'products.versions').response) : err(res, 404, 'not_found');
    if ((m = /^\/v1\/products\/([^/]+)$/.exec(p))) return decodeURIComponent(m[1]) === product.product_id ? json(res, 200, productRow()) : err(res, 404, 'not_found');
    if ((m = /^\/v1\/versions\/([^/]+)\/facts$/.exec(p))) {
      if (decodeURIComponent(m[1]) !== versionId) return err(res, 404, 'not_found');
      const cursor = url.searchParams.get('cursor');
      const page = entries.entries.find(e => e.endpoint === 'versions.facts' && (cursor ? e.params.cursor === cursor : e.params.cursor === undefined));
      if (!page) return err(res, 404, 'not_found');
      const factType = url.searchParams.get('fact_type');
      return json(res, 200, factType ? { ...page.response, facts: page.response.facts.filter(f => f.fact_type === factType) } : page.response);
    }
    if (p === '/v1/network-hospitals/export') return json(res, 200, { data: [], next_cursor: null });
    return err(res, 404, 'not_found');
  } catch (error) { console.error('server error', error?.message); return err(res, 500, 'internal_error'); }
});
server.listen(port, '127.0.0.1', () => console.log(`fss-v08-server listening 127.0.0.1:${port} (version ${versionId}, pack ${pack.pack_version.slice(0, 12)}, ${packBytes.length} bytes)`));
