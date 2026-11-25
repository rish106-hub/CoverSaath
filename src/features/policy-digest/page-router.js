// Policy digest page routing and call packing (ADR 0040, W2 spec B2 and B3). Pure and deterministic: no model, database or network.
// Pages are routed to call groups G1 to G9 by a fixed lexicon, dropped when they read as schedule, identity or contact content,
// and packed into bounded calls. The model never decides what it sees.
import { containsContactValue } from '../chat-answer-guard/index.js';
import { looksLikeSchedule } from '../policy-evidence/index.js';
import { holdsIdentityLabel } from '../../backend/services/policy-evidence-service.js';

export const DIGEST_GROUPS = Object.freeze(['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8', 'G9']);

// A1 sections (fixed order) and A3 topics. `group` is the call group that builds the section. Section 16 is code only.
const section = (key, heading, group, topics, subs = null) => Object.freeze({ key, heading, group, topics: Object.freeze(topics), subs: subs && Object.freeze(subs) });
export const DIGEST_SECTIONS = Object.freeze([
  section('plan', 'Plan and sum insured', 'G1', ['sum_insured', 'plan_option', 'policy_type', 'family_floater', 'cumulative_si']),
  section('room_icu', 'Room rent and ICU', 'G2', ['room_rent_limit', 'room_category', 'icu_limit', 'proportionate_deduction']),
  section('waiting', 'Waiting periods', 'G3', ['initial_waiting', 'ped_waiting', 'specific_waiting', 'maternity_waiting', 'waiting_reduction'], [
    { sub: 'initial', heading: 'Initial' }, { sub: 'ped', heading: 'Pre-existing diseases' }, { sub: 'specific', heading: 'Specific diseases' }]),
  section('exclusions', 'Exclusions', 'G4', ['permanent_exclusion', 'specific_exclusion'], [
    { sub: 'permanent', heading: 'Permanent' }, { sub: 'other', heading: 'Specific and other' }]),
  section('copay', 'Co-payment and deductible', 'G5', ['copay', 'deductible', 'zone_copay']),
  section('sublimits', 'Sub-limits', 'G2', ['disease_sublimit', 'procedure_sublimit', 'modern_treatment']),
  section('day_care', 'Day care treatment', 'G5', ['day_care']),
  section('pre_post', 'Pre- and post-hospitalisation', 'G5', ['pre_hosp', 'post_hosp']),
  section('other_benefits', 'AYUSH, domiciliary, organ donor and ambulance', 'G6', ['ayush', 'domiciliary', 'organ_donor', 'ambulance']),
  section('bonus_restore', 'Bonus and restore benefits', 'G6', ['cumulative_bonus', 'restore_benefit', 'multiplier']),
  section('claims', 'Claims process and timelines', 'G7', ['cashless', 'reimbursement', 'intimation_timeline', 'document_timeline', 'settlement_timeline']),
  section('renewal', 'Renewal, portability and migration', 'G8', ['renewal', 'grace_period', 'portability', 'migration']),
  section('cancellation', 'Cancellation and free look', 'G8', ['free_look', 'cancellation_refund']),
  section('definitions', 'Definitions', 'G9', ['definition']),
  section('optional_covers', 'Optional covers and variants', 'G1', ['optional_cover', 'variant']),
]);
export const OPEN_QUESTIONS_HEADING = 'Open questions and conflicts';
export const sectionByKey = key => DIGEST_SECTIONS.find(entry => entry.key === key) ?? null;
export const sectionsOfGroup = group => DIGEST_SECTIONS.filter(entry => entry.group === group);

// Lowercase stems, at least 12 per group, drawn from the A1 headings and A3 topics. Score of a page = distinct stems found.
export const DIGEST_GROUP_TERMS = Object.freeze({
  G1: ['sum insured', 'plan option', 'plan variant', 'policy type', 'family floater', 'floater', 'individual', 'cumulative', 'base cover', 'optional cover', 'add-on', 'rider', 'variant', 'super top', 'eligibility', 'entry age'],
  G2: ['room rent', 'room category', 'single private room', 'shared room', 'icu', 'intensive care', 'proportionate', 'sub-limit', 'sublimit', 'capped', 'per day', 'cataract', 'modern treatment', 'robotic', 'per illness', 'limit of'],
  G3: ['waiting', 'pre-existing', 'ped', '30 days', '24 months', '36 months', '48 months', 'specific disease', 'continuous coverage', 'initial waiting', 'maternity', 'waiting period', 'reduction', 'cooling', 'moratorium', 'listed condition'],
  G4: ['exclusion', 'excluded', 'not covered', 'shall not be liable', 'permanent exclusion', 'cosmetic', 'war', 'nuclear', 'self-inflicted', 'dental', 'obesity', 'infertility', 'experimental', 'hazardous', 'substance', 'congenital', 'we will not pay'],
  G5: ['co-pay', 'copay', 'co-payment', 'deductible', 'day care', 'daycare', 'pre-hospitalisation', 'post-hospitalisation', 'pre-hospitalization', 'post-hospitalization', '60 days', '90 days', 'zone', 'percentage of', 'hours', 'procedure', 'agreed'],
  G6: ['ayush', 'domiciliary', 'organ donor', 'ambulance', 'bonus', 'cumulative bonus', 'no claim bonus', 'restore', 'restoration', 'recharge', 'reinstatement', 'multiplier', 'health check', 'second opinion', 'home care', 'wellness'],
  G7: ['claim', 'cashless', 'reimbursement', 'intimation', 'notify', 'tpa', 'network hospital', 'settlement', 'pre-authorisation', 'pre-authorization', 'claim form', 'documents required', 'discharge summary', 'within 48 hours', 'grievance', 'submit'],
  G8: ['renewal', 'renew', 'portability', 'migration', 'grace period', 'free look', 'free-look', 'cancellation', 'cancel', 'refund', 'lapse', 'termination', 'surrender', 'continuity', 'premium refund', 'port'],
  G9: ['means', 'defined', 'definition', 'hospital', 'medical practitioner', 'illness', 'injury', 'accident', 'day care centre', 'pre-existing disease', 'policy period', 'insured person', 'network provider', 'medically necessary', 'reasonable and customary', 'domiciliary hospitalisation'],
});

// B3: own fact key to call group. Prefix rules end in "*". Keys outside the map are not sent.
export const DIGEST_FACT_GROUP = Object.freeze({
  sum_insured: 'G1', plan_option: 'G1',
  'room_rent_*': 'G2', icu_limit_text: 'G2', sub_limit: 'G2',
  'waiting_*': 'G3',
  clause_exclusion: 'G4',
  deductible: 'G5', copay_percent: 'G5', copay_option: 'G5', pre_hospitalisation_days: 'G5', post_hospitalisation_days: 'G5',
  'ncb_*': 'G6', loyalty_bonus: 'G6', clause_restoration: 'G6', clause_ayush: 'G6',
  claim_submission_deadline: 'G7',
  grace_period: 'G8', free_look_period: 'G8',
});
// B3: the only personal_value keys a digest call may carry. They are values, not identifiers, and still go through the gate.
export const DIGEST_PERSONAL_VALUE_KEYS = Object.freeze(['sum_insured', 'plan_option', 'deductible', 'copay_option']);
export function groupForFactKey(key) {
  if (typeof key !== 'string') return null;
  if (Object.hasOwn(DIGEST_FACT_GROUP, key)) return DIGEST_FACT_GROUP[key];
  for (const [pattern, group] of Object.entries(DIGEST_FACT_GROUP)) if (pattern.endsWith('*') && key.startsWith(pattern.slice(0, -1))) return group;
  return null;
}

export const LIMITS = Object.freeze({ INSURER_BYTES: 24_000, OWN_BYTES: 6_000, MAX_CALLS: 24, MAX_GROUPS_PER_PAGE: 3, MIN_SCORE: 2 });
const byteLength = text => Buffer.byteLength(text, 'utf8');
const lower = text => String(text ?? '').normalize('NFKC').toLowerCase();

// A stem matches at the start of a word (so "renew" finds "renewal" but "port" does not find "support").
const escape = term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TERM_MATCHERS = Object.freeze(Object.fromEntries(DIGEST_GROUPS.map(group => [group, DIGEST_GROUP_TERMS[group].map(term => new RegExp(`(?<![a-z0-9])${escape(term)}`, 'u'))])));

/** Distinct lexicon stems of a group found in the text. */
export function scoreGroup(text, group) {
  const haystack = lower(text);
  let hits = 0;
  for (const matcher of TERM_MATCHERS[group]) if (matcher.test(haystack)) hits += 1;
  return hits;
}

/** Groups a text routes to: score of 2 or more, best first (ties in group order), at most 3. Empty when none; `definitions` rule applies to whole pages only. */
export function routeText(text) {
  return DIGEST_GROUPS.map(group => ({ group, score: scoreGroup(text, group) }))
    .filter(entry => entry.score >= LIMITS.MIN_SCORE)
    .sort((a, b) => b.score - a.score || DIGEST_GROUPS.indexOf(a.group) - DIGEST_GROUPS.indexOf(b.group))
    .slice(0, LIMITS.MAX_GROUPS_PER_PAGE)
    .map(entry => entry.group);
}

const windowsOf = text => String(text).split(/(?<=[.!?])\s+|\n+/).map(part => part.trim()).filter(Boolean);
/** True when a text window reads as schedule content or holds an identity label. */
export const noisyWindow = text => looksLikeSchedule('', text) || holdsIdentityLabel(text);

/** A page is dropped before any model call: contact value anywhere, or schedule or identity content in more than half of its windows. */
export function dropPage(text) {
  if (containsContactValue(text)) return true;
  const windows = windowsOf(text);
  if (windows.length === 0) return true;
  return windows.filter(noisyWindow).length * 2 > windows.length;
}

/**
 * B2 routing. `pages`: [{ documentId, pageNumber, text, pageSha256? }] of one insurer pack, in any order.
 * Returns { byGroup: { G1: [page...], ... }, stats: { dropped_pages, unrouted_pages, routed_pages } }; every group list is in page order.
 */
export function routePages(pages) {
  const byGroup = Object.fromEntries(DIGEST_GROUPS.map(group => [group, []]));
  const stats = { dropped_pages: 0, unrouted_pages: 0, routed_pages: 0 };
  const ordered = [...pages].sort((a, b) => String(a.documentId).localeCompare(String(b.documentId)) || a.pageNumber - b.pageNumber);
  for (const page of ordered) {
    if (typeof page?.text !== 'string' || !Number.isSafeInteger(page.pageNumber) || page.pageNumber < 1 || dropPage(page.text)) { stats.dropped_pages += 1; continue; }
    let groups = routeText(page.text);
    if (groups.length === 0 && (lower(page.text).match(/\b(?:means|defined)\b/g) ?? []).length >= 2) groups = ['G9'];
    if (groups.length === 0) { stats.unrouted_pages += 1; continue; }
    stats.routed_pages += 1;
    for (const group of groups) byGroup[group].push(page);
  }
  return { byGroup, stats };
}

export const insurerRef = (documentId, pageNumber) => `ip:${documentId}:${pageNumber}`;

// Cuts text to at most `max` UTF-8 bytes at a line (or, failing that, character) boundary. The cut text is still verbatim.
function clipBytes(text, max) {
  if (byteLength(text) <= max) return text;
  let out = '';
  for (const line of text.split('\n')) {
    const next = out ? `${out}\n${line}` : line;
    if (byteLength(next) > max) break;
    out = next;
  }
  if (out) return out;
  let cut = '';
  for (const char of text) { if (byteLength(cut + char) > max) break; cut += char; }
  return cut;
}

/** Packs entries ({ bytes }) into consecutive batches of at most `max` bytes, in order. An entry over the bound sits alone (callers clip first). */
function pack(entries, max) {
  const batches = [];
  let current = [];
  let used = 0;
  for (const entry of entries) {
    if (current.length > 0 && used + entry.bytes > max) { batches.push(current); current = []; used = 0; }
    current.push(entry);
    used += entry.bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * B2 packing. `routed` is routePages().byGroup; `own` is { G1: { windows: [{ ref, page, text }], facts: [{ ref, label, value, page }] }, ... } (already gated by the
 * caller; optional per group). Each group becomes consecutive calls: at most 24,000 UTF-8 bytes of insurer page text and 6,000 bytes of own text per call,
 * split by page order. Own content rides in the first calls of its group (extra own-only calls when it needs more than one batch).
 * At most 24 calls in all: while over, the tail call of the group with most calls is dropped and counted as `overflow_calls` (its sections end as "Not built").
 * Returns { calls: [{ group, index, sections: [{ key, heading, topics }], pages: [{ ref, source, page, text }], own_facts: [...] }], stats }.
 */
export function planCalls({ routed, own = {} }) {
  const perGroup = [];
  const stats = { insurer_calls: 0, own_only_calls: 0, overflow_calls: 0, clipped_pages: 0 };
  for (const group of DIGEST_GROUPS) {
    const insurerEntries = (routed[group] ?? []).map(page => {
      const text = clipBytes(page.text, LIMITS.INSURER_BYTES);
      if (text !== page.text) stats.clipped_pages += 1;
      return { bytes: byteLength(text), page: { ref: insurerRef(page.documentId, page.pageNumber), source: 'insurer_wording', page: page.pageNumber, text } };
    });
    const ownEntries = [
      ...(own[group]?.windows ?? []).map(item => { const text = clipBytes(item.text, LIMITS.OWN_BYTES); return { bytes: byteLength(text), page: { ref: item.ref, source: 'own_pdf', page: item.page, text } }; }),
      ...(own[group]?.facts ?? []).map(item => ({ bytes: byteLength(item.value) + byteLength(item.label), fact: { ref: item.ref, label: item.label, value: item.value, page: item.page ?? null } })),
    ];
    const insurerBatches = pack(insurerEntries, LIMITS.INSURER_BYTES);
    const ownBatches = pack(ownEntries, LIMITS.OWN_BYTES);
    const count = Math.max(insurerBatches.length, ownBatches.length);
    stats.own_only_calls += Math.max(0, ownBatches.length - insurerBatches.length);
    const calls = [];
    for (let index = 0; index < count; index += 1) {
      const ownBatch = ownBatches[index] ?? [];
      calls.push({
        group, index,
        sections: sectionsOfGroup(group).map(({ key, heading, topics }) => ({ key, heading, topics: [...topics] })),
        pages: [...(insurerBatches[index] ?? []).map(entry => entry.page), ...ownBatch.filter(entry => entry.page).map(entry => entry.page)],
        own_facts: ownBatch.filter(entry => entry.fact).map(entry => entry.fact),
      });
    }
    stats.insurer_calls += insurerBatches.length;
    perGroup.push(calls);
  }
  while (perGroup.reduce((sum, calls) => sum + calls.length, 0) > LIMITS.MAX_CALLS) {
    let longest = 0;
    perGroup.forEach((calls, index) => { if (calls.length > perGroup[longest].length) longest = index; });
    perGroup[longest].pop();
    stats.overflow_calls += 1;
  }
  return { calls: perGroup.flat(), stats };
}
