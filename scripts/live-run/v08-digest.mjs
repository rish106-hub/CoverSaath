// Pure helpers for the digest arm (W2 slice S8). No I/O. Spec: CoverSaath-evaldata/v08/p4/W2-digest-spec.md D9 + E.
// The chat stream exposes meta.retrieval_mode (event "meta"); cited ids live in answer.sources[] when the product adds them.
// Anything the API does not expose stays null (never guessed).
const pageOf = s => s?.page ?? s?.page_number ?? s?.pageNumber ?? null;
const idOf = s => [s?.id, s?.chunk_id, s?.chunkId, s?.digest_line_id, s?.line_id].find(v => typeof v === 'string' && v) ?? null;
export const isDigestId = id => typeof id === 'string' && id.startsWith('digest:');

// meta: parsed "meta" event (or null); a: parsed "answer" event (or null). Returns the digest fields for one row.
export function deriveDigest(meta, a, { goldPages = [] } = {}) {
  const sources = Array.isArray(a?.sources) ? a.sources : [];
  const digestSources = sources.filter(s => isDigestId(idOf(s)));
  const fromAnswer = Array.isArray(a?.digest_line_ids) ? a.digest_line_ids.filter(isDigestId) : [];
  const ids = [...new Set([...digestSources.map(idOf), ...fromAnswer])];
  const retrievalMode = meta?.retrieval_mode ?? a?.retrieval_mode ?? null;
  const served = retrievalMode === null && !ids.length ? null : retrievalMode === 'digest' && ids.length > 0;
  const fallback = meta?.fallback_reason ?? a?.fallback_reason ?? null;
  const calls = meta?.model_calls ?? a?.model_calls ?? null;
  const pages = [...new Set(digestSources.map(pageOf).filter(p => p != null))];
  // Facts-only digest turn: mode digest, no digest: line cited, but the answer rests on the household's facts (facts_used or fact sources).
  const factsN = Array.isArray(a?.facts_used) ? a.facts_used.length : Number.isFinite(a?.facts_used_n) ? a.facts_used_n : null;
  const factsUsed = (factsN ?? 0) > 0 || sources.some(s => s?.kind === 'fact');
  const factsOnly = retrievalMode === null && !ids.length ? null : retrievalMode === 'digest' && ids.length === 0 && factsUsed;
  const gold = [...new Set(goldPages.filter(p => p != null))];
  return {
    retrieval_mode: retrievalMode, digest_cited_ids: ids, digest_cited_pages: pages,
    digest_served: served, digest_facts_only: factsOnly,
    fallback_reason: served === true || factsOnly === true ? null : (typeof fallback === 'string' ? fallback : null),
    model_calls: Number.isFinite(calls) ? calls : null,
    gold_pages: gold,
    digest_coverage: gold.length && pages.length ? gold.some(p => pages.includes(p)) : gold.length && served !== null ? false : null,
  };
}

// Oracle lines: gold evidence quotes only, never the own_schedule ones (those are schedule values, not wording).
export const oracleLines = item => (item.evidence ?? []).filter(e => e.quote && e.source !== 'own_schedule').map(e => ({ page: e.page, line: e.quote }));

// Digest fallback_reason enum (product meta). Values outside it are still counted, under their own name.
export const FALLBACK_REASONS = ['unknown', 'numbers_unverified', 'budget_refused', 'provider_failure', 'consent_required', 'no_digest', 'no_lines', 'guard', 'rests_on_nothing', 'deadline', 'placeholder_unresolved'];
const pctile = (xs, p) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : null; };
// rows: eval rows. Returns null when no row has arm=digest.
export function digestSummary(rows) {
  const xs = rows.filter(r => r.arm === 'digest');
  if (!xs.length) return null;
  const known = xs.filter(r => r.digest_served !== null && r.digest_served !== undefined);
  const served = known.filter(r => r.digest_served === true).length;
  const factsOnly = known.filter(r => r.digest_served === false && r.digest_facts_only === true).length;
  const fb = {}; for (const r of known.filter(r => r.digest_served === false && r.digest_facts_only !== true)) { const k = r.fallback_reason ?? 'unknown'; fb[k] = (fb[k] ?? 0) + 1; }
  const fallbackTable = [...FALLBACK_REASONS.map(k => ({ reason: k, n: fb[k] ?? 0, in_enum: true })), ...Object.keys(fb).filter(k => !FALLBACK_REASONS.includes(k)).sort().map(k => ({ reason: k, n: fb[k], in_enum: false }))];
  const calls = xs.map(r => r.model_calls).filter(Number.isFinite);
  const covRows = xs.filter(r => r.answerable === 'wording' && r.digest_coverage !== null && r.digest_coverage !== undefined);
  return {
    n: xs.length, served_known: known.length, served, served_rate: known.length ? served / known.length : null,
    facts_only: factsOnly, served_incl_facts_only: served + factsOnly, served_rate_incl_facts_only: known.length ? (served + factsOnly) / known.length : null,
    fallback_total: known.length - served - factsOnly, fallback_rate: known.length ? (known.length - served - factsOnly) / known.length : null, fallback_by_reason: fb, fallback_table: fallbackTable,
    model_calls_mean: calls.length ? calls.reduce((a, b) => a + b, 0) / calls.length : null, model_calls_of: calls.length,
    model_calls_p95: pctile(calls, 0.95), model_calls_two_share: calls.length ? calls.filter(c => c >= 2).length / calls.length : null,
    coverage: { yes: covRows.filter(r => r.digest_coverage === true).length, of: covRows.length },
    p50_ms: pctile(xs.map(r => r.ms), 0.5), p95_ms: pctile(xs.map(r => r.ms), 0.95),
  };
}
const pc = v => (v === null || v === undefined ? '-' : `${Math.round(100 * v)}%`);
export function digestMarkdown(s) {
  if (!s) return [];
  const fb = Object.entries(s.fallback_by_reason).map(([k, v]) => `${k} ${v}`).join(', ') || (s.served_known ? 'none' : '-');
  const incl = s.served_known ? `${s.served_incl_facts_only ?? s.served}/${s.served_known} (${pc(s.served_rate_incl_facts_only ?? s.served_rate)})` : '-';
  const calls = s.model_calls_mean === null ? '-' : `mean ${s.model_calls_mean.toFixed(2)}, p95 ${s.model_calls_p95 ?? '-'}, 2+ calls ${pc(s.model_calls_two_share)}`;
  const out = ['## Digest arm', '', '| rows | served rate (excl facts-only) | served rate (incl facts-only) | facts-only | fallback rate | fallback by reason | model calls/turn | coverage (gold page in cited digest lines) | p50 ms | p95 ms |', '|---|---|---|---|---|---|---|---|---|---|',
    `| ${s.n} | ${s.served_known ? `${s.served}/${s.served_known} (${pc(s.served_rate)})` : '- (API exposes no retrieval_mode/ids)'} | ${incl} | ${s.facts_only ?? 0} | ${pc(s.fallback_rate)} | ${fb} | ${calls} | ${s.coverage.of ? `${s.coverage.yes}/${s.coverage.of} (${pc(s.coverage.yes / s.coverage.of)})` : '-'} | ${s.p50_ms ?? '-'} | ${s.p95_ms ?? '-'} |`, ''];
  if (s.fallback_table && s.served_known) out.push('### Digest fallback by reason', '', '| reason | rows | share of known | in enum |', '|---|---|---|---|', ...s.fallback_table.map(t => `| ${t.reason} | ${t.n} | ${pc(t.n / s.served_known)} | ${t.in_enum ? 'yes' : 'no'} |`), '');
  return out;
}
