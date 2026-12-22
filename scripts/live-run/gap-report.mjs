// TPR S0 gap report: prints the one-line headline of a dev and a held-out summary, flags regressions against a base run, and owns the hash manifest and
// the row checks of the held-out set. Why it exists: the held-out score is the number that cannot be tuned against, so everything that reads it lives in
// one pure, I/O-light file that never prints a row id, a question or a reply (the summaries it reads hold counts only).
// Usage: node scripts/live-run/gap-report.mjs --dev <s.json> --heldout <s.json> [--base-dev <s.json> --base-heldout <s.json>]
//          | --write-manifest <dir> | --verify-manifest <dir> | --verify-set <dir> [--pre-freeze] [--expect-digest <sha256>]
//   Exit 1 when a regression code fires (needs the base summaries) or either set has errors; exit 2 on a usage error or a refused gate.
//   --verify-set needs V08_HELDOUT_OK=1 and --expect-digest (sha256 of MANIFEST.sha256), except --pre-freeze, which is refused once sealed/ is read-only or uchg.
// Headline sources: tree, profile, digest, code_decided, model_calls_per_q, seen and unseen come from the held-out summary; wrong_verdicts and errors are
// summed over both sets. code_decided is a share of the answerable rows. The decline set has seen=null and counts in n only.

import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { norm, MUST_NOT_RULES, GUARD_SETS } from './v08-score.mjs';

// Percentages are kept as integer tenths so the 2-point and 5-point boundaries never flip on float noise (0.7 * 100 is 70.00000000000001).
const tenths = (count, n) => (n ? Math.round((count * 1000) / n) : 0);
const fmt = value => (value / 10).toFixed(1);
const sha8 = value => String(value ?? 'unknown').slice(0, 8);
const sumBy = (products, pick) => products.filter(pick).reduce((total, product) => ({ n: total.n + product.n, strict: total.strict + product.strict_v3 }), { n: 0, strict: 0 });

export function headline(dev, heldout) {
  const heldoutT = tenths(heldout.strict_v3, heldout.n);
  const devT = tenths(dev.strict_v3, dev.n);
  const unseen = sumBy(heldout.by_product ?? [], product => product.seen === false);
  const seen = sumBy(heldout.by_product ?? [], product => product.seen === true);
  const perQuestion = heldout.n ? (heldout.model_calls_answer + heldout.model_calls_router) / heldout.n : 0;
  return [
    'TPR', `tree=${sha8(heldout.tree_sha)}`, `profile=${heldout.profile}`, `digest=${sha8(heldout.digest)}`,
    `heldout_strict=${fmt(heldoutT)}%(${heldout.n})`, `wrong_verdicts=${dev.wrong_verdict_v3 + heldout.wrong_verdict_v3}`,
    `dev_strict=${fmt(devT)}%(${dev.n})`, `gap=${fmt(devT - heldoutT)}`,
    `code_decided=${fmt(tenths(heldout.code_decided, heldout.answerable_n))}%`, `model_calls_per_q=${perQuestion.toFixed(2)}`,
    `unseen_strict=${fmt(tenths(unseen.strict, unseen.n))}%`, `seen_strict=${fmt(tenths(seen.strict, seen.n))}%`,
    `errors=${dev.errors + heldout.errors}`,
  ].join(' ');
}

// base and branch are { dev, heldout } summaries. Codes follow the plan: any wrong verdict on either set; held-out strict down more than 2 points;
// any must-decline row answered; gap up more than 5 points.
export function regression(base, branch) {
  const codes = [];
  if (branch.dev.wrong_verdict_v3 > 0 || branch.heldout.wrong_verdict_v3 > 0) codes.push('wrong_verdict');
  const baseHeldout = tenths(base.heldout.strict_v3, base.heldout.n);
  const branchHeldout = tenths(branch.heldout.strict_v3, branch.heldout.n);
  if (baseHeldout - branchHeldout > 20) codes.push('heldout_drop_gt2');
  if (branch.dev.decline_answered > 0 || branch.heldout.decline_answered > 0) codes.push('decline_answered');
  const baseGap = tenths(base.dev.strict_v3, base.dev.n) - baseHeldout;
  const branchGap = tenths(branch.dev.strict_v3, branch.dev.n) - branchHeldout;
  if (branchGap - baseGap > 50) codes.push('gap_up_gt5');
  return codes;
}

// ---- shared path and wording loaders (re-exported by v08-offline.mjs) ----

const sha256Of = bytes => createHash('sha256').update(bytes).digest('hex');

// Relative paths inside a manifest resolve against the manifest file's own directory (pin P13); absolute paths are used as they are.
export const resolveManifestPath = (manifestDir, path) => (isAbsolute(path) ? path : resolve(manifestDir, path));

// Builds a pack body from a wording source. A `.json` pack is returned as is. A golden-reading `.pages.txt` holds `##### DOCUMENT sha256=<hex> doc_type=<t>`
// blocks with `[[page N]]` markers; only the wording block is kept (a cis or other document is never answer wording), one chunk per page.
export function loadWordingPack(path, { uin = 'unknown' } = {}) {
  const text = readFileSync(path, 'utf8');
  if (path.endsWith('.json')) {
    const body = JSON.parse(text);
    if (!Array.isArray(body?.chunks) || !body?.version?.versionId) throw new Error('wording pack json needs chunks and version.versionId');
    return body;
  }
  const headers = [...text.matchAll(/^##### DOCUMENT sha256=(\S+) doc_type=(\S+).*$/gm)];
  const at = headers.findIndex(header => header[2] === 'wording');
  if (at < 0) throw new Error('wording source has no doc_type=wording block');
  const bodyStart = headers[at].index + headers[at][0].length;
  const block = text.slice(bodyStart, at + 1 < headers.length ? headers[at + 1].index : text.length);
  const parts = block.split(/^\[\[page (\d+)\]\]\s*$/m);
  const pages = [];
  for (let i = 1; i < parts.length; i += 2) {
    const pageText = parts[i + 1].trim();
    if (pageText) pages.push({ pageNumber: Number(parts[i]), text: pageText });
  }
  if (!pages.length) throw new Error('wording block has no pages');
  const versionId = `ho-${uin}`;
  const documentId = `doc_${versionId}`;
  return {
    packVersion: 'f'.repeat(64), product: { productId: `prod_${versionId}` }, version: { versionId },
    documents: [{ documentId, sha256: 'd'.repeat(64), pages: pages.map(page => ({ pageNumber: page.pageNumber, pageSha256: 'a'.repeat(64) })) }],
    chunks: pages.map((page, index) => ({ id: `${documentId}:p${page.pageNumber}:c${index}`, documentId, pageNumber: page.pageNumber, text: page.text })),
  };
}

// ---- hash manifest (freeze of the held-out set) ----

const FROZEN_DIRS = ['sealed', 'schedules'];

function filesUnder(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => (entry.isDirectory() ? filesUnder(join(root, entry.name)) : [join(root, entry.name)]));
}
const frozenFiles = dir => FROZEN_DIRS.flatMap(name => filesUnder(join(dir, name))).map(file => relative(dir, file).split(sep).join('/')).sort();
const readJsonIf = path => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null);

// Wording sources of the set live outside the set folder (golden-reading-v2 files); they are listed by the path the manifest gives.
function wordingSources(dir) {
  const manifest = readJsonIf(join(dir, 'heldout.manifest.json'));
  return (manifest?.products ?? []).map(product => product.wording?.path).filter(Boolean).map(path => resolveManifestPath(dir, path));
}

export function writeManifest(dir) {
  const lines = [...frozenFiles(dir), ...wordingSources(dir)].sort()
    .map(path => `${sha256Of(readFileSync(isAbsolute(path) ? path : join(dir, path)))}  ${path}`);
  writeFileSync(join(dir, 'MANIFEST.sha256'), `${lines.join('\n')}\n`);
  return lines.length;
}

export function verifyManifest(dir) {
  const manifestPath = join(dir, 'MANIFEST.sha256');
  if (!existsSync(manifestPath)) return { ok: false, bad: ['MANIFEST.sha256'] };
  const listed = new Map();
  for (const line of readFileSync(manifestPath, 'utf8').split('\n')) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    if (match) listed.set(match[2], match[1]);
  }
  const bad = [];
  for (const [path, sha] of listed) {
    const file = isAbsolute(path) ? path : join(dir, path);
    if (!existsSync(file) || sha256Of(readFileSync(file)) !== sha) bad.push(path);
  }
  for (const path of frozenFiles(dir)) if (!listed.has(path)) bad.push(path);
  return { ok: bad.length === 0, bad };
}

// ---- row checks of the held-out set (lead only) ----

const squash = text => norm(text).replace(/\s+/g, ' ').trim();
const KINDS = ['yes_no', 'duration', 'amount', 'percent', 'text'];
const ANSWERABLE = ['wording', 'schedule', 'unanswerable', 'out_of_scope'];
const MIXES = ['plain', 'hinglish', 'typo_story', 'two_in_one', 'member', 'decline'];
const isNumber = value => typeof value === 'number' && Number.isFinite(value);
const textList = value => Array.isArray(value) && value.every(entry => typeof entry === 'string');

function valueOk(expected) {
  const { kind, value } = expected;
  if (kind === 'yes_no') return value === true || value === false || value === 'depends';
  if (kind === 'duration') return Boolean(value) && ['days', 'months', 'years'].filter(unit => isNumber(value[unit])).length === 1;
  if (kind === 'amount') return Boolean(value) && isNumber(value.rupees);
  if (kind === 'percent') return Boolean(value) && isNumber(value.percent);
  return value === null;
}

export function rowSchemaOk(row) {
  const expected = row?.expected;
  if (!expected || typeof row.id !== 'string' || !/^ho1-[A-Z0-9]+-\d{2}$/.test(row.id)) return false;
  if (typeof row.uin !== 'string' || typeof row.question !== 'string' || !row.question.trim() || typeof row.bucket !== 'string') return false;
  if (!ANSWERABLE.includes(row.answerable) || row.variant !== 'all' || !MIXES.includes(row.ho_mix)) return false;
  if (!(row.ho_member === null || row.ho_member === undefined || typeof row.ho_member === 'string')) return false;
  if (typeof row.wording_sha !== 'string' || row.wording_sha.length !== 8) return false;
  if (!KINDS.includes(expected.kind) || !valueOk(expected) || typeof expected.short_answer !== 'string') return false;
  if (!textList(expected.must_mention) || !textList(expected.must_not_say) || !Array.isArray(expected.accept_alternates)) return false;
  if (expected.must_not_rules !== undefined && !(Array.isArray(expected.must_not_rules) && expected.must_not_rules.every(rule => Object.hasOwn(MUST_NOT_RULES, rule)))) return false;
  if (expected.value === 'depends' && !(typeof expected.unclear_reason === 'string' && expected.unclear_reason.trim())) return false;
  if (row.traps !== undefined && !(Array.isArray(row.traps) && row.traps.every(trap => Object.hasOwn(GUARD_SETS, trap)))) return false;
  return Array.isArray(row.evidence) && row.evidence.every(entry => Number.isInteger(entry.page) && typeof entry.quote === 'string' && ['wording', 'own_schedule'].includes(entry.source));
}

// The per-20 mix of the author brief: 8 plain, 4 Hinglish, 3 typo or story, 3 two-in-one or member (at least 1 of each), 2 must-decline; scaled by rows / 20.
function mixOk(rows, rowCount) {
  const k = rowCount / 20;
  const count = mix => rows.filter(row => row.ho_mix === mix).length;
  return rows.length === rowCount && count('plain') === 8 * k && count('hinglish') === 4 * k && count('typo_story') === 3 * k
    && count('two_in_one') + count('member') === 3 * k && count('two_in_one') >= k && count('member') >= k && count('decline') === 2 * k;
}

export function verifySet(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'heldout.manifest.json'), 'utf8'));
  const result = { rows: 0, schema_fail: [], quote_fail: [], mix_fail: [] };
  const failed = (list, id) => { if (!list.includes(id)) list.push(id); };
  const entries = [...manifest.products.map(product => ({ ...product, mix: true })), ...(manifest.declines ? [{ uin: 'DECLINES', mix: false, ...manifest.declines }] : [])];
  for (const entry of entries) {
    const rows = JSON.parse(readFileSync(resolveManifestPath(dir, entry.golden), 'utf8'));
    result.rows += rows.length;
    const pack = loadWordingPack(resolveManifestPath(dir, entry.pack ?? entry.wording.path), { uin: entry.uin });
    const wordingPages = new Map();
    for (const chunk of pack.chunks) wordingPages.set(chunk.pageNumber, `${wordingPages.get(chunk.pageNumber) ?? ''} ${squash(chunk.text)}`);
    const schedulePages = new Map();
    if (entry.schedule) {
      for (const page of JSON.parse(readFileSync(resolveManifestPath(dir, entry.schedule), 'utf8')).pages ?? []) {
        schedulePages.set(page.page, `${schedulePages.get(page.page) ?? ''} ${(page.blocks ?? []).map(block => squash(block.text)).join(' ')}`);
      }
    }
    for (const row of rows) {
      if (!rowSchemaOk(row)) failed(result.schema_fail, row.id);
      for (const evidence of row.evidence ?? []) {
        const pages = evidence.source === 'own_schedule' ? schedulePages : wordingPages;
        if (!(pages.get(evidence.page) ?? '').includes(squash(evidence.quote))) failed(result.quote_fail, row.id);
      }
    }
    if (entry.mix && !mixOk(rows, entry.rows ?? 20)) result.mix_fail.push(entry.uin);
  }
  return result;
}

// Same gate as the score run: a post-freeze check needs the env var and the digest; the author-phase check (--pre-freeze) is refused once sealed/ is frozen.
export function gateVerifySet(dir, { preFreeze = false, expectDigest = null, env = process.env } = {}) {
  const sealed = join(dir, 'sealed');
  if (preFreeze) {
    let frozen = false;
    try { frozen = (statSync(sealed).mode & 0o222) === 0; } catch { frozen = false; }
    try { frozen = frozen || /\buchg\b/.test(execFileSync('ls', ['-ldO', sealed], { encoding: 'utf8' })); } catch { /* no file flags on this platform */ }
    return frozen ? 'refused: --pre-freeze after sealed/ is read-only or uchg' : null;
  }
  if (env.V08_HELDOUT_OK !== '1') return 'refused: --verify-set needs V08_HELDOUT_OK=1';
  const manifestPath = join(dir, 'MANIFEST.sha256');
  if (!existsSync(manifestPath) || !expectDigest || sha256Of(readFileSync(manifestPath)) !== expectDigest) return 'refused: --expect-digest does not match the set digest';
  return null;
}

// ---- CLI ----

const USAGE = 'usage: node scripts/live-run/gap-report.mjs --dev <s.json> --heldout <s.json> [--base-dev <s.json> --base-heldout <s.json>] | --write-manifest <dir> | --verify-manifest <dir> | --verify-set <dir>';

function main(argv) {
  const arg = name => {
    const index = argv.indexOf(`--${name}`);
    if (index < 0) return undefined;
    const value = argv[index + 1];
    return typeof value === 'string' && !value.startsWith('--') ? value : '';
  };
  const readSummary = path => JSON.parse(readFileSync(resolve(path), 'utf8'));
  if (arg('write-manifest')) { console.log(`manifest lines=${writeManifest(resolve(arg('write-manifest')))}`); return 0; }
  if (arg('verify-manifest')) {
    const checked = verifyManifest(resolve(arg('verify-manifest')));
    console.log(checked.ok ? 'manifest ok' : `manifest bad: ${checked.bad.join(' ')}`);
    return checked.ok ? 0 : 1;
  }
  if (arg('verify-set')) {
    const dir = resolve(arg('verify-set'));
    const refusal = gateVerifySet(dir, { preFreeze: argv.includes('--pre-freeze'), expectDigest: arg('expect-digest') });
    if (refusal) { console.error(refusal); return 2; }
    const checked = verifySet(dir);
    console.log(`rows=${checked.rows} schema_fail=${checked.schema_fail.length}${checked.schema_fail.length ? ` [${checked.schema_fail.join(' ')}]` : ''} quote_fail=${checked.quote_fail.length}${checked.quote_fail.length ? ` [${checked.quote_fail.join(' ')}]` : ''} mix_fail=${checked.mix_fail.length}${checked.mix_fail.length ? ` [${checked.mix_fail.join(' ')}]` : ''}`);
    return checked.schema_fail.length || checked.quote_fail.length || checked.mix_fail.length ? 1 : 0;
  }
  if (!arg('dev') || !arg('heldout')) { console.error(USAGE); return 2; }
  const branch = { dev: readSummary(arg('dev')), heldout: readSummary(arg('heldout')) };
  console.log(headline(branch.dev, branch.heldout));
  let codes = [];
  if (arg('base-dev') && arg('base-heldout')) {
    codes = regression({ dev: readSummary(arg('base-dev')), heldout: readSummary(arg('base-heldout')) }, branch);
    if (codes.length) console.log(`regression: ${codes.join(' ')}`);
  }
  return codes.length || branch.dev.errors > 0 || branch.heldout.errors > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
