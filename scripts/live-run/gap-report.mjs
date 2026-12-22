// TPR S0 gap report: prints the one-line headline of a dev and a held-out summary, flags regressions against a base run, and owns the hash manifest and
// the row checks of the held-out set. Why it exists: the held-out score is the number that cannot be tuned against, so everything that reads it lives in
// one pure, I/O-light file that never prints a row id, a question or a reply (the summaries it reads hold counts only).
// Usage: node scripts/live-run/gap-report.mjs --dev <s.json> --heldout <s.json> [--base-dev <s.json> --base-heldout <s.json>]
//          | --write-manifest <dir> | --verify-manifest <dir> | --verify-set <dir> [--pre-freeze] [--expect-digest <sha256>]
//   Exit 1 when a regression code fires (needs the base summaries) or either set has errors; exit 2 on a usage error or a refused gate.
//   --verify-set needs V08_HELDOUT_OK=1 and --expect-digest (sha256 of MANIFEST.sha256), except --pre-freeze, which is refused once sealed/ is read-only or uchg.
// Headline sources: tree, profile, digest, code_decided, model_calls_per_q, seen and unseen come from the held-out summary; wrong_verdicts and errors are
// summed over both sets. code_decided is a share of the answerable rows. The decline set has seen=null and counts in n only.

import { readFileSync, readdirSync, statSync, writeFileSync, existsSync, realpathSync } from 'node:fs';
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

// S3 gate codes (TPR record-path shadow), in a fixed order, each at most once. Plan: 0 opposite verdicts vs the key and the new path complete (form +
// record) on at least half of the answerable held-out rows. The other codes keep the run honest: errors, a changed served answer, a missing shadow event.
export function s3Gate(dev, heldout) {
  const codes = [];
  const sets = [dev.shadow, heldout.shadow];
  if ((dev.errors ?? 0) + (heldout.errors ?? 0) > 0) codes.push('errors');
  if (sets.some(set => set.old_path_identical !== true)) codes.push('old_path_changed');
  if (sets.some(set => (set.missing_events ?? 0) + (set.extra_events ?? 0) > 0)) codes.push('shadow_missing');
  if (sets.some(set => (set.vs_key?.opposite ?? 0) > 0)) codes.push('shadow_opposite');
  if (heldout.shadow.answerable_n === 0 || 2 * heldout.shadow.answerable_complete < heldout.shadow.answerable_n) codes.push('complete_lt50');
  return codes;
}

function shadowTail(dev, heldout) {
  const ho = heldout.shadow;
  const dv = dev.shadow;
  const decided = dv.decided + ho.decided;
  const pct = (count, n) => `${fmt(tenths(count, n))}%`;
  const codes = s3Gate(dev, heldout);
  return [
    'shadow=on', `decided=${decided}`, `opposite=${dv.vs_key.opposite + ho.vs_key.opposite}/${decided}`,
    `ho_complete=${pct(ho.answerable_complete, ho.answerable_n)}(${ho.answerable_complete}/${ho.answerable_n})`,
    `ho_form_complete=${pct(ho.answerable_form_complete, ho.answerable_n)}`, `ho_new_complete=${pct(ho.answerable_new_complete, ho.answerable_n)}`,
    `ho_term_hit=${pct(ho.answerable_term_hit, ho.answerable_n)}`,
    `dev_complete=${pct(dv.answerable_complete, dv.answerable_n)}(${dv.answerable_complete}/${dv.answerable_n})`,
    `old_path_identical=${dv.old_path_identical === true && ho.old_path_identical === true ? 'yes' : 'no'}`,
    `shadow_missing=${(dv.missing_events ?? 0) + (dv.extra_events ?? 0) + (ho.missing_events ?? 0) + (ho.extra_events ?? 0)}`,
    `s3=${codes.length ? `FAIL:${codes.join(',')}` : 'PASS'}`,
  ].join(' ');
}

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
    ...(dev.shadow && heldout.shadow ? [shadowTail(dev, heldout)] : []),
  ].join(' ');
}

// Exact fractions (BigInt), so a 2-point or 5-point boundary never depends on rounding: a share is { n: strict, d: total }, 0 rows count as 0.
const share = (strict, total) => ({ n: BigInt(total ? strict : 0), d: BigInt(total || 1) });
const minus = (x, y) => ({ n: x.n * y.d - y.n * x.d, d: x.d * y.d });
const exceedsPoints = (diff, points) => diff.n * 100n > BigInt(points) * diff.d;

// base and branch are { dev, heldout } summaries. Codes follow the plan: any wrong verdict on either set; held-out strict down more than 2 points;
// any must-decline row answered; gap up more than 5 points.
export function regression(base, branch) {
  const codes = [];
  if (branch.dev.wrong_verdict_v3 > 0 || branch.heldout.wrong_verdict_v3 > 0) codes.push('wrong_verdict');
  const baseHeldout = share(base.heldout.strict_v3, base.heldout.n);
  const branchHeldout = share(branch.heldout.strict_v3, branch.heldout.n);
  if (exceedsPoints(minus(baseHeldout, branchHeldout), 2)) codes.push('heldout_drop_gt2');
  // A must-decline row answered counts against the base, not against 0: the S0 base already answers 3 held-out and 8 dev rows.
  if (branch.dev.decline_answered > base.dev.decline_answered || branch.heldout.decline_answered > base.heldout.decline_answered) codes.push('decline_answered');
  const baseGap = minus(share(base.dev.strict_v3, base.dev.n), baseHeldout);
  const branchGap = minus(share(branch.dev.strict_v3, branch.dev.n), branchHeldout);
  if (exceedsPoints(minus(branchGap, baseGap), 5)) codes.push('gap_up_gt5');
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

// Entries of a set manifest: every product plus the decline set. The tag (uin, seen) is set after the spread so a manifest cannot rename them:
// the decline set is always uin 'declines' with seen null, so it never counts in the seen or unseen share.
export function manifestEntries(manifest) {
  return [...(manifest.products ?? []).map(product => ({ ...product })), ...(manifest.declines ? [{ ...manifest.declines, uin: 'declines', seen: null }] : [])];
}
// Every file a run opens for one entry: golden, split, the wording (pack or wording.path) and the schedule.
export const openedPaths = (dir, entry) => [entry.golden, entry.split, entry.pack ?? entry.wording?.path, entry.schedule].filter(Boolean).map(path => resolveManifestPath(dir, path));
// Every file the freeze must cover: the opened ones plus both spellings of the wording source.
const frozenPaths = (dir, entry) => [...openedPaths(dir, entry), ...[entry.pack, entry.wording?.path].filter(Boolean).map(path => resolveManifestPath(dir, path))];

const MANIFEST_FILE = 'heldout.manifest.json';
const listedForm = (dir, absolute) => { const inside = relative(dir, absolute); return inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside.split(sep).join('/') : absolute; };

export function writeManifest(dir) {
  if (existsSync(join(dir, 'sealed', '_blind'))) throw Object.assign(new Error('sealed/_blind exists: remove the blind pass before the freeze'), { code: 'BLIND_PRESENT' });
  const manifest = readJsonIf(join(dir, MANIFEST_FILE));
  const absolute = new Set(frozenFiles(dir).map(path => join(dir, path)));
  if (manifest) {
    absolute.add(join(dir, MANIFEST_FILE));
    for (const entry of manifestEntries(manifest)) for (const path of frozenPaths(dir, entry)) absolute.add(path);
  }
  const lines = [...new Set([...absolute].map(path => listedForm(dir, path)))].sort()
    .map(path => `${sha256Of(readFileSync(isAbsolute(path) ? path : join(dir, path)))}  ${path}`);
  writeFileSync(join(dir, 'MANIFEST.sha256'), `${lines.join('\n')}\n`);
  return lines.length;
}

// Real paths of every file MANIFEST.sha256 lists (verifyManifest has already compared their hashes).
export function listedRealPaths(dir) {
  const listed = new Set();
  for (const line of readFileSync(join(dir, 'MANIFEST.sha256'), 'utf8').split('\n')) {
    const match = /^[0-9a-f]{64} {2}(.+)$/.exec(line);
    if (match && existsSync(isAbsolute(match[1]) ? match[1] : join(dir, match[1]))) listed.add(realpathSync(isAbsolute(match[1]) ? match[1] : join(dir, match[1])));
  }
  return listed;
}

// Paths that hold a "sealed" folder segment once symlinks are resolved: held-out rows live there and are read only behind the held-out gate.
export const inSealedFolder = path => { let real = path; try { real = realpathSync(path); } catch { /* a missing file is refused later */ } return real.split(sep).includes('sealed'); };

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
// Kinds rule: at least 10 yes_no per 20 rows and at least 3 distinct expected kinds in the product.
function mixOk(rows, rowCount) {
  const k = rowCount / 20;
  const count = mix => rows.filter(row => row.ho_mix === mix).length;
  const kinds = new Set(rows.map(row => row.expected?.kind));
  return rows.length === rowCount && count('plain') === 8 * k && count('hinglish') === 4 * k && count('typo_story') === 3 * k
    && count('two_in_one') + count('member') === 3 * k && count('two_in_one') >= k && count('member') >= k && count('decline') === 2 * k
    && rows.filter(row => row.expected?.kind === 'yes_no').length >= 10 * k && kinds.size >= 3;
}

// Decline set: 46 rows = 30 must-decline, 6 schedule-pointer (schedule items with no own-schedule evidence), 10 must-answer twins (wording items).
function declineSetOk(rows) {
  const mustDecline = rows.filter(row => ['unanswerable', 'out_of_scope'].includes(row.answerable)).length;
  const pointer = rows.filter(row => row.answerable === 'schedule' && !(row.evidence ?? []).some(entry => entry.source === 'own_schedule')).length;
  const answer = rows.filter(row => row.answerable === 'wording').length;
  return rows.length === 46 && mustDecline === 30 && pointer === 6 && answer === 10;
}

// The three fact keys a schedule file may carry (pin P7); every other printed line lives in `pages` only.
const SCHEDULE_FACT_KEYS = ['policy_period', 'premium_total', 'sum_insured'];

// sealed/_blind (the blind second pass) is never read: only the files the manifest names are opened.
export function verifySet(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8'));
  const result = { rows: 0, schema_fail: [], quote_fail: [], mix_fail: [] };
  const failed = (list, id) => { if (!list.includes(id)) list.push(id); };
  for (const entry of manifestEntries(manifest)) {
    const rows = JSON.parse(readFileSync(resolveManifestPath(dir, entry.golden), 'utf8'));
    result.rows += rows.length;
    const pack = loadWordingPack(resolveManifestPath(dir, entry.pack ?? entry.wording.path), { uin: entry.uin });
    const wordingPages = new Map();
    for (const chunk of pack.chunks) wordingPages.set(chunk.pageNumber, `${wordingPages.get(chunk.pageNumber) ?? ''} ${squash(chunk.text)}`);
    const schedulePages = new Map();
    if (entry.schedule) {
      const schedule = JSON.parse(readFileSync(resolveManifestPath(dir, entry.schedule), 'utf8'));
      for (const page of schedule.pages ?? []) schedulePages.set(page.page, `${schedulePages.get(page.page) ?? ''} ${(page.blocks ?? []).map(block => squash(block.text)).join(' ')}`);
      const keys = (schedule.facts ?? []).map(fact => fact.factKey).sort();
      if (keys.length !== SCHEDULE_FACT_KEYS.length || keys.some((key, index) => key !== SCHEDULE_FACT_KEYS[index])) failed(result.schema_fail, `schedule:${entry.uin}`);
    }
    for (const row of rows) {
      if (!rowSchemaOk(row)) failed(result.schema_fail, row.id);
      for (const evidence of row.evidence ?? []) {
        const pages = evidence.source === 'own_schedule' ? schedulePages : wordingPages;
        if (!(pages.get(evidence.page) ?? '').includes(squash(evidence.quote))) failed(result.quote_fail, row.id);
      }
    }
    if (entry.uin === 'declines' ? !declineSetOk(rows) : !mixOk(rows, entry.rows ?? 20)) result.mix_fail.push(entry.uin);
  }
  return result;
}

// Refuses a golden or split under a "sealed" folder unless the held-out gate has passed; with --pre-freeze (no gate) the folder must be this set's own sealed/.
export function sealedGuard(dir, { gated, preFreeze = false }) {
  const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8'));
  const ownSealed = existsSync(join(dir, 'sealed')) ? realpathSync(join(dir, 'sealed')) : null;
  for (const entry of manifestEntries(manifest)) {
    for (const path of [entry.golden, entry.split].filter(Boolean).map(file => resolveManifestPath(dir, file))) {
      if (!inSealedFolder(path) || gated) continue;
      const real = existsSync(path) ? realpathSync(path) : path;
      if (!preFreeze || !ownSealed || !real.startsWith(`${ownSealed}${sep}`)) return 'refused: a sealed folder is read only behind the held-out gate (or from this set\'s own sealed/ with --pre-freeze)';
    }
  }
  return null;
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
  if (arg('write-manifest')) {
    try { console.log(`manifest lines=${writeManifest(resolve(arg('write-manifest')))}`); return 0; } catch (error) { if (error.code === 'BLIND_PRESENT') { console.error(`refused: ${error.message}`); return 2; } throw error; }
  }
  if (arg('verify-manifest')) {
    const checked = verifyManifest(resolve(arg('verify-manifest')));
    console.log(checked.ok ? 'manifest ok' : `manifest bad: ${checked.bad.join(' ')}`);
    return checked.ok ? 0 : 1;
  }
  if (arg('verify-set')) {
    const dir = resolve(arg('verify-set'));
    const preFreeze = argv.includes('--pre-freeze');
    const refusal = gateVerifySet(dir, { preFreeze, expectDigest: arg('expect-digest') });
    if (refusal) { console.error(refusal); return 2; }
    if (!preFreeze) {
      const frozen = verifyManifest(dir);
      if (!frozen.ok) { console.error(`refused: ${frozen.bad.length} set file(s) differ from MANIFEST.sha256`); return 2; }
    }
    const guard = sealedGuard(dir, { gated: !preFreeze, preFreeze });
    if (guard) { console.error(guard); return 2; }
    const checked = verifySet(dir);
    console.log(`rows=${checked.rows} schema_fail=${checked.schema_fail.length}${checked.schema_fail.length ? ` [${checked.schema_fail.join(' ')}]` : ''} quote_fail=${checked.quote_fail.length}${checked.quote_fail.length ? ` [${checked.quote_fail.join(' ')}]` : ''} mix_fail=${checked.mix_fail.length}${checked.mix_fail.length ? ` [${checked.mix_fail.join(' ')}]` : ''}`);
    return checked.schema_fail.length || checked.quote_fail.length || checked.mix_fail.length ? 1 : 0;
  }
  if (!arg('dev') || !arg('heldout')) { console.error(USAGE); return 2; }
  const branch = { dev: readSummary(arg('dev')), heldout: readSummary(arg('heldout')) };
  // Base summaries never carry a shadow block, so only the two branch summaries are checked.
  if (Boolean(branch.dev.shadow) !== Boolean(branch.heldout.shadow)) { console.error('refused: shadow block on one set only'); return 2; }
  const shadowOn = Boolean(branch.dev.shadow);
  console.log(headline(branch.dev, branch.heldout));
  let codes = [];
  if (arg('base-dev') && arg('base-heldout')) {
    codes = regression({ dev: readSummary(arg('base-dev')), heldout: readSummary(arg('base-heldout')) }, branch);
    if (codes.length) console.log(`regression: ${codes.join(' ')}`);
  }
  const s3Codes = shadowOn ? s3Gate(branch.dev, branch.heldout) : [];
  if (shadowOn) console.log(s3Codes.length ? `s3: FAIL ${s3Codes.join(' ')}` : 's3: PASS');
  return codes.length || s3Codes.length || branch.dev.errors > 0 || branch.heldout.errors > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
