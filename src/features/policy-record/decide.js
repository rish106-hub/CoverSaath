// Code verdict engine for the policy record (TPR S3, W5). It turns one question form plus one typed policy record into yes, no,
// depends or stated, and it exists so that shadow mode can compare a deterministic answer with the model answer. It is pure: no
// clock (the date arrives as the `today` argument), no I/O, no logging, no model call. It never throws and never mutates its input.
//
// Why so cautious: a yes or no is returned only when one table row fires on a source the user confirmed (or a reviewed term with a
// readable plain answer). Every other input answers depends. Date maths uses integer day counts, never a Date object, so the answer
// can not drift with the machine clock or time zone.
import { TERM_GROUPS, TERM_CONDITION_KEYS } from '../../contracts/policy-terms.js';
import { MEMBER_RELATIONSHIPS } from '../../contracts/member-relationships.js';
import {
  DECISION_TABLE_VERSION, FORM_KEYS, FORM_ASKS, ASKS_HANDLED, VALUE_ASKS, ASK_TERM_GROUPS, ITEM_CATEGORIES, FORM_MEMBERS, FORM_SETTINGS,
  FORM_CONFIDENCE, SIGNAL_KEYS, NEGATION_WORDS, NEGATION_PHRASES, NEGATION_RAW, APOSTROPHES, WAIT_CONDITION_PHRASES, BOOL_STATUS_FACT_KEYS,
  PER_BY_FACT_KEY, SHARE_TERM_KEYS, SHARE_MAY_KEYS, WAITS_FOR_TERM, REQUIRED_WAIT, ANCHOR_FACT_KEY, DERIVED_STATUS, GUARD_DETAILS, ROWS,
} from './decision-table.js';

export const DECIDE_VERSION = 'decide/v5';

const RECORD_VERSION = 'policy-record/v1';
const GROUP_OF = new Map(Object.entries(TERM_GROUPS).flatMap(([group, keys]) => keys.map(key => [key, group])));
const NEGATION_WORD_SET = new Set(NEGATION_WORDS);
const REQUIRED_FORM_KEYS = FORM_KEYS.filter(key => key !== 'signals');
const NO_VALUE = Object.freeze({ kind: 'none', n: null, per: null });
const VALUE_KINDS = ['amount', 'percent_of_si', 'percent_of_claim', 'days', 'months', 'count'];
const COVERED_STATUSES = ['covered', 'covered_with_limit'];

function deepFreeze(node) {
  if (node !== null && typeof node === 'object' && !Object.isFrozen(node)) {
    Object.freeze(node);
    for (const child of Object.values(node)) deepFreeze(child);
  }
  return node;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = value => typeof value === 'number' && Number.isFinite(value);

// ---- civil dates (integer arithmetic only) ---------------------------------------------------------------------------------

const isLeapYear = year => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const daysInMonth = (year, month) => [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];

function parseIso(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const year = Number(text.slice(0, 4));
  const month = Number(text.slice(5, 7));
  const day = Number(text.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

function daysFromCivil(yearIn, month, day) {
  const year = month <= 2 ? yearIn - 1 : yearIn;
  const era = Math.floor(year / 400);
  const yearOfEra = year - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

function civilFromDays(daysIn) {
  const shifted = daysIn + 719468;
  const era = Math.floor(shifted / 146097);
  const dayOfEra = shifted - era * 146097;
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365);
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthPart = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * monthPart + 2) / 5) + 1;
  const month = monthPart < 10 ? monthPart + 3 : monthPart - 9;
  return { year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day };
}

const formatIso = ({ year, month, day }) => `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

function addDaysIso(text, count) {
  const parts = parseIso(text);
  return formatIso(civilFromDays(daysFromCivil(parts.year, parts.month, parts.day) + count));
}

// Calendar months, clamped to the end of the target month (31 January + 1 month = 28 or 29 February).
function addMonthsIso(text, count) {
  const parts = parseIso(text);
  const total = parts.year * 12 + (parts.month - 1) + count;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  return formatIso({ year, month, day: Math.min(parts.day, daysInMonth(year, month)) });
}

// A stored day count is read as whole months only when it matches the year (365) plus 30-day month pattern the extractor writes.
function monthsOf(dayCount) {
  if (!Number.isInteger(dayCount) || dayCount < 0) return null;
  const years = Math.floor(dayCount / 365);
  const rest = dayCount - 365 * years;
  return rest % 30 === 0 && rest / 30 <= 11 ? 12 * years + rest / 30 : null;
}

// ---- text checks -----------------------------------------------------------------------------------------------------------

const stripApostrophes = text => APOSTROPHES.reduce((out, mark) => out.split(mark).join(''), text);

function normaliseText(text) {
  const folded = stripApostrophes(text).normalize('NFKC').toLowerCase();
  const raw = NEGATION_RAW.some(part => folded.includes(part));
  const tokens = stripApostrophes(folded.replace(/\p{Cf}/gu, '')).split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  return { raw, tokens, phrase: ` ${tokens.join(' ')} ` };
}

const hasPhrase = (normalised, phrase) => normalised.phrase.includes(` ${phrase} `);
const holdsNegation = normalised => normalised.raw || normalised.tokens.some(token => NEGATION_WORD_SET.has(token))
  || NEGATION_PHRASES.some(phrase => hasPhrase(normalised, phrase));

// ---- validation ------------------------------------------------------------------------------------------------------------

function readForm(form) {
  if (!isObject(form)) return null;
  const keys = Object.keys(form);
  if (keys.some(key => !FORM_KEYS.includes(key)) || REQUIRED_FORM_KEYS.some(key => !keys.includes(key))) return null;
  const { ask, term_keys: termKeys, item, member, holding, setting, confidence } = form;
  if (!FORM_ASKS.includes(ask) || !FORM_MEMBERS.includes(member) || !FORM_SETTINGS.includes(setting) || !FORM_CONFIDENCE.includes(confidence)) return null;
  if (!Array.isArray(termKeys) || termKeys.length > 3) return null;
  const keyList = [];
  for (let index = 0; index < termKeys.length; index += 1) {
    const key = termKeys[index];
    if (typeof key !== 'string' || !GROUP_OF.has(key) || keyList.includes(key)) return null;
    keyList.push(key);
  }
  if (!isObject(item)) return null;
  const itemKeys = Object.keys(item);
  if (itemKeys.length !== 2 || !itemKeys.includes('category') || !itemKeys.includes('text')) return null;
  if (!ITEM_CATEGORIES.includes(item.category) || typeof item.text !== 'string') return null;
  if ([...item.text].length > 60 || /[\p{Cc}\p{Cf}]/u.test(item.text)) return null;
  const holdingOk = (Number.isSafeInteger(holding) && holding >= 0) || holding === 'all' || holding === 'unspecified';
  if (!holdingOk) return null;
  let signals = null;
  if (keys.includes('signals')) {
    const raw = form.signals;
    if (!isObject(raw)) return null;
    const signalKeys = Object.keys(raw);
    if (signalKeys.some(key => !SIGNAL_KEYS.includes(key) || typeof raw[key] !== 'boolean')) return null;
    signals = { negation: raw.negation, full_ask: raw.full_ask, amount_named: raw.amount_named };
  }
  return {
    ask, termKeys: keyList, item: { category: item.category, text: item.text }, member, confidence,
    // Missing signals count as the cautious value (P7): negated, full ask, amount named.
    negationMissing: signals === null || typeof signals.negation !== 'boolean',
    negation: signals !== null && signals.negation === true,
    fullAsk: signals === null || signals.full_ask !== false,
    amountNamed: signals === null || signals.amount_named !== false,
  };
}

function readRecord(record) {
  if (!isObject(record) || record.recordVersion !== RECORD_VERSION) return null;
  if (!Array.isArray(record.schedule) || !Array.isArray(record.members)) return null;
  if (!isObject(record.product) || !Array.isArray(record.product.terms)) return null;
  return record;
}

const validToday = today => parseIso(today) !== null;

// ---- per-source reading ----------------------------------------------------------------------------------------------------

function shapeMatches(shape, value, boolListed) {
  if (shape === 'any') return true;
  if (!isObject(value)) return false;
  if (shape === 'text') return typeof value.text === 'string';
  if (shape === 'bool_unlisted') return typeof value.value === 'boolean' && !boolListed;
  if (shape === 'bool_true') return value.value === true;
  if (shape === 'bool_false') return value.value === false;
  if (shape === 'amount_pos') return isCount(value.amountMinor) && value.amountMinor > 0;
  if (shape === 'amount_zero') return value.amountMinor === 0;
  if (shape === 'bp_pos') return isCount(value.bp) && value.bp > 0;
  if (shape === 'bp_zero') return value.bp === 0;
  if (shape === 'days_pos') return isCount(value.days) && value.days > 0;
  if (shape === 'days_nonneg') return isCount(value.days) && value.days >= 0;
  return false;
}

function deriveStatus(value, group, factKey) {
  const boolListed = typeof factKey === 'string' && BOOL_STATUS_FACT_KEYS.includes(factKey);
  for (const line of DERIVED_STATUS) {
    if (line.groups.includes(group) && shapeMatches(line.shape, value, boolListed)) return line.status;
  }
  return 'unclear';
}

const isReviewed = src => src.type === 'product' && src.entry.trust === 'reviewed';
const isRegistryShaped = value => isObject(value) && typeof value.kind !== 'string';

function statusOf(src, group) {
  const { entry } = src;
  if (src.type === 'schedule') return deriveStatus(entry.value, group, entry.factKey);
  if (isReviewed(src)) return deriveStatus(entry.value, group, null);
  if (isRegistryShaped(entry.value)) return deriveStatus(entry.value, group, null);
  return typeof entry.status === 'string' ? entry.status : 'unclear';
}

function valueOf(src, group) {
  const { entry } = src;
  const { value } = entry;
  if (!isObject(value)) return NO_VALUE;
  if (typeof value.kind === 'string') {
    if (!VALUE_KINDS.includes(value.kind) || !isCount(value.n)) return NO_VALUE;
    return { kind: value.kind, n: value.n, per: typeof value.per === 'string' ? value.per : null };
  }
  const per = src.type === 'schedule' ? (PER_BY_FACT_KEY[entry.factKey] ?? null) : null;
  if (isCount(value.amountMinor)) return { kind: 'amount', n: value.amountMinor, per };
  if (isCount(value.bp)) return { kind: group === 'share' ? 'percent_of_claim' : 'percent_of_si', n: value.bp, per: null };
  if (isCount(value.days)) return { kind: 'days', n: value.days, per: null };
  return NO_VALUE;
}

function ynOf(src, group) {
  if (src.type === 'schedule') return src.entry.status === 'user_confirmed' && src.entry.sourceTier === 'user_declaration';
  return isReviewed(src) && src.entry.plainAnswer === true && statusOf(src, group) !== 'unclear';
}

function sourceLabel(src) {
  if (src === null) return 'none';
  if (src.type === 'product') return isReviewed(src) ? 'reviewed' : 'read';
  const { entry } = src;
  if (entry.status === 'user_confirmed') return 'schedule_confirmed';
  if (entry.status === 'reviewed_reference') return 'schedule_reference';
  if (entry.sourceTier === 'ida_wording') return 'schedule_insurer';
  return 'schedule_printed';
}

const sameAmount = (left, right) => {
  const lift = value => (value.kind === 'days' && monthsOf(value.n) !== null ? { kind: 'months', n: monthsOf(value.n) } : { kind: value.kind, n: value.n });
  const a = lift(left);
  const b = lift(right);
  return a.kind === b.kind && a.n === b.n;
};

// Same value for the conflict check: unclear on either side counts as different.
function sameValue(left, right) {
  if (left.st !== right.st || left.st === 'unclear') return false;
  if (left.nv.kind === 'none' && right.nv.kind === 'none') return true;
  return sameAmount(left.nv, right.nv);
}

// Everything known about one term key: its product term, schedule entries, deciding source and derived reading.
function analyse(ctx, key) {
  const found = ctx.analysed.get(key);
  if (found) return found;
  const group = GROUP_OF.get(key);
  const product = ctx.record.product.terms.find(term => isObject(term) && term.termKey === key) ?? null;
  const entries = ctx.record.schedule
    .filter(entry => isObject(entry) && entry.termKey === key)
    .sort((left, right) => (String(left.factKey) + String(left.scopeKey) < String(right.factKey) + String(right.scopeKey) ? -1 : 1));
  const productSrc = product === null ? null : { type: 'product', entry: product };
  const scheduleSrcs = entries.map(entry => ({ type: 'schedule', entry }));
  const confirmed = scheduleSrcs.find(src => src.entry.status === 'user_confirmed');
  const D = confirmed ?? productSrc ?? scheduleSrcs[0] ?? null;
  const read = src => ({ st: statusOf(src, group), nv: valueOf(src, group), yn: ynOf(src, group), src });
  const result = {
    key, group, P: product, S: entries, productSrc, scheduleSrcs, D,
    reading: src => read(src),
    st: D === null ? null : statusOf(D, group),
    nv: D === null ? NO_VALUE : valueOf(D, group),
    yn: D === null ? false : ynOf(D, group),
  };
  ctx.analysed.set(key, result);
  return result;
}

// ---- share state (C.4) -----------------------------------------------------------------------------------------------------

function shareState(ctx) {
  if (ctx.share) return ctx.share;
  let clear = true;
  const values = [];
  for (const key of SHARE_TERM_KEYS) {
    const info = analyse(ctx, key);
    const sources = [...info.scheduleSrcs, ...(info.productSrc ? [info.productSrc] : [])];
    for (const src of sources) {
      const reading = info.reading(src);
      const conflicting = src.entry.status === 'conflicting' || src.entry.trust === 'conflicting';
      if (conflicting || !(reading.st === 'not_stated' || reading.st === 'covered')) clear = false;
      if (reading.nv.n > 0 && (reading.nv.kind === 'amount' || reading.nv.kind.startsWith('percent'))) {
        values.push({ termKey: key, role: 'share', kind: reading.nv.kind, n: reading.nv.n, per: null, iso: null, confirmed: reading.yn });
      }
    }
  }
  ctx.share = { clear, values: clear ? [] : values };
  return ctx.share;
}

// ---- waits (C.8) -----------------------------------------------------------------------------------------------------------

function applicableWaits(ctx, key) {
  const out = [];
  const add = wait => { if (!out.includes(wait)) out.push(wait); };
  if (GROUP_OF.get(key) === 'wait') add(key);
  for (const wait of WAITS_FOR_TERM[key] ?? []) add(wait);
  for (const [name, phrase] of Object.entries(WAIT_CONDITION_PHRASES)) {
    if (hasPhrase(ctx.text, phrase)) { add(`wait.specific.${name}`); add('wait.specific'); }
  }
  if (ctx.form.item.category === 'joint_replacement') { add('wait.specific.joint_replacement'); add('wait.specific'); }
  const initial = analyse(ctx, 'wait.initial');
  if (initial.D !== null && initial.st !== 'not_stated') add('wait.initial');
  return out;
}

function anchorDate(ctx) {
  const entry = ctx.record.schedule.find(item => isObject(item) && item.factKey === ANCHOR_FACT_KEY && item.scopeKey === '' && item.status === 'user_confirmed');
  const iso = entry && isObject(entry.value) ? entry.value.iso : null;
  return parseIso(iso) === null ? null : iso;
}

function waitEnd(anchor, nv) {
  if (nv.kind === 'months') return addMonthsIso(anchor, nv.n);
  const byDays = addDaysIso(anchor, nv.n);
  const months = monthsOf(nv.n);
  if (months === null) return byDays;
  const byCalendar = addMonthsIso(anchor, months);
  // The later end is taken so that a wait never ends early (P23).
  return byCalendar > byDays ? byCalendar : byDays;
}

function evaluateWaits(ctx, key) {
  const causes = [];
  const waitValue = info => ({ termKey: info.key, role: 'wait', kind: info.nv.kind, n: info.nv.n, per: null, iso: null, confirmed: info.yn });
  for (const wait of applicableWaits(ctx, key)) {
    const info = analyse(ctx, wait);
    if (info.D === null) continue;
    const conflicting = info.S.some(entry => entry.status === 'conflicting') || (info.P !== null && info.P.trust === 'conflicting');
    if (info.st === 'not_stated') {
      if (!info.yn) causes.push({ kind: 'unknown', detail: 'wait_unverified', values: [] });
      continue;
    }
    const lengthKnown = (info.nv.kind === 'days' || info.nv.kind === 'months') && info.nv.n >= 0;
    if (conflicting || info.st !== 'covered_after_wait' || !lengthKnown) { causes.push({ kind: 'unknown', detail: 'wait_n_unknown', values: [] }); continue; }
    if (info.nv.n === 0) {
      if (!info.yn) causes.push({ kind: 'unknown', detail: 'wait_unverified', values: [waitValue(info)] });
      continue;
    }
    if (ctx.members.length === 0) { causes.push({ kind: 'unknown', detail: 'anchor_missing', values: [waitValue(info)] }); continue; }
    const confirmedStart = anchorDate(ctx);
    for (const member of ctx.members) {
      const since = isObject(member) ? member.insuredSince : null;
      if (parseIso(since) === null) { causes.push({ kind: 'unknown', detail: 'anchor_missing', values: [waitValue(info)] }); continue; }
      const anchor = confirmedStart !== null && confirmedStart > since ? confirmedStart : since;
      const anchorConfirmed = confirmedStart !== null && confirmedStart >= since;
      const end = waitEnd(anchor, info.nv);
      if (!(ctx.today > end)) {
        causes.push({ kind: 'running', detail: anchorConfirmed ? 'anchor_confirmed' : 'anchor_printed', end, values: [waitValue(info)], confirmed: info.yn });
      } else if (!info.yn) {
        causes.push({ kind: 'unknown', detail: 'wait_unverified', values: [waitValue(info)] });
      } else if (!anchorConfirmed) {
        causes.push({ kind: 'unconfirmed', detail: 'anchor_printed', values: [waitValue(info)] });
      }
    }
  }
  const unknown = causes.find(cause => cause.kind === 'unknown');
  if (unknown) return { reason: 'wait_date_unknown', detail: unknown.detail, values: unknown.values };
  const running = causes.filter(cause => cause.kind === 'running');
  if (running.length > 0) {
    const latest = running.reduce((best, cause) => (cause.end > best.end ? cause : best));
    const endValue = { termKey: key, role: 'wait_end', kind: 'date', n: null, per: null, iso: latest.end, confirmed: latest.confirmed };
    return { reason: 'wait_running', detail: latest.detail, values: [...latest.values, endValue] };
  }
  const unconfirmed = causes.find(cause => cause.kind === 'unconfirmed');
  if (unconfirmed) return { reason: 'wait_anchor_unconfirmed', detail: unconfirmed.detail, values: unconfirmed.values };
  return null;
}

// ---- wait trace (CARD-R1) --------------------------------------------------------------------------------------------------
// A verdict-neutral reading of every wait that applies to the asked terms, for the comparison card only. It mirrors the states evaluateWaits walks
// through but feeds no verdict, reason, row, detail, value, gap or citation. Entries carry no member id and no member date: the card may show that a
// wait is over or running, never whose date decided it. Rejected alternative: reading the verdict's wait_running/wait_end values, because a
// finished wait leaves no trace in a verdict and an unread wait would look the same as a finished one.
function waitTrace(ctx, termKeys) {
  const entries = [];
  for (const termKey of termKeys) {
    for (const waitKey of applicableWaits(ctx, termKey)) {
      const info = analyse(ctx, waitKey);
      const entry = (state, extra = {}) => ({
        termKey, waitKey, state, source: sourceLabel(info.D), lengthConfirmed: info.yn, kind: info.nv.kind,
        n: Number.isSafeInteger(info.nv.n) ? info.nv.n : null, end: null, anchorConfirmed: null, citation: citationsOf(info)[0] ?? null, ...extra,
      });
      if (info.D === null) { entries.push(entry('not_read')); continue; }
      if (info.st === 'not_stated') { entries.push(entry('not_stated')); continue; }
      const conflicting = info.S.some(item => item.status === 'conflicting') || (info.P !== null && info.P.trust === 'conflicting');
      const lengthKnown = (info.nv.kind === 'days' || info.nv.kind === 'months') && info.nv.n >= 0;
      if (conflicting || info.st !== 'covered_after_wait' || !lengthKnown) { entries.push(entry('length_unknown')); continue; }
      if (info.nv.n === 0) { entries.push(entry('none')); continue; }
      if (ctx.members.length === 0) { entries.push(entry('anchor_missing')); continue; }
      const confirmedStart = anchorDate(ctx);
      for (const member of ctx.members) {
        const since = isObject(member) ? member.insuredSince : null;
        if (parseIso(since) === null) { entries.push(entry('anchor_missing')); continue; }
        const anchor = confirmedStart !== null && confirmedStart > since ? confirmedStart : since;
        const anchorConfirmed = confirmedStart !== null && confirmedStart >= since;
        const end = waitEnd(anchor, info.nv);
        entries.push(entry(ctx.today > end ? 'ended' : 'running', { end, anchorConfirmed }));
      }
    }
  }
  return entries;
}

// ---- share trace (CARD-R3) -------------------------------------------------------------------------------------------------
function shareTrace(ctx) {
  const entries = [];
  for (const termKey of SHARE_TERM_KEYS) {
    const info = analyse(ctx, termKey);
    const sources = [...info.scheduleSrcs, ...(info.productSrc ? [info.productSrc] : [])];
    const conditional = SHARE_MAY_KEYS.includes(termKey);
    if (sources.length === 0) { entries.push({ termKey, state: 'not_read', source: 'none', confirmed: false, kind: 'none', n: null, conditional, citation: null }); continue; }
    for (const src of sources) {
      const reading = info.reading(src);
      const conflicting = src.entry.status === 'conflicting' || src.entry.trust === 'conflicting';
      let state = 'unclear';
      if (conflicting) state = 'conflicting';
      else if (reading.st === 'not_stated') state = 'not_stated';
      else if (reading.st === 'covered') state = 'none';
      else if (reading.nv.n > 0 && (reading.nv.kind === 'amount' || reading.nv.kind.startsWith('percent'))) state = 'share';
      const c = src.type === 'product' && isObject(src.entry.citation) ? src.entry.citation : null;
      const page = c ? (c.pageNumber ?? c.page) : null;
      const citation = c ? { page: Number.isSafeInteger(page) ? page : null, quote: typeof c.quote === 'string' ? c.quote : null, documentSha256: typeof c.documentSha256 === 'string' ? c.documentSha256 : null } : null;
      entries.push({ termKey, state, source: sourceLabel(src), confirmed: reading.yn === true, kind: reading.nv.kind, n: Number.isSafeInteger(reading.nv.n) ? reading.nv.n : null, conditional, citation });
    }
  }
  return entries;
}

// ---- rows ------------------------------------------------------------------------------------------------------------------

const hit = (verdict, reason, detail = null, extra = {}) => ({ verdict, reason, detail, values: [], gaps: [], ...extra });
const limitValue = info => (info.nv.kind === 'none' ? [] : [{ termKey: info.key, role: 'limit', kind: info.nv.kind, n: info.nv.n, per: info.nv.per, iso: null, confirmed: info.yn }]);
const statedValue = info => (info.nv.kind === 'none' ? [] : [{ termKey: info.key, role: 'value', kind: info.nv.kind, n: info.nv.n, per: info.nv.per, iso: null, confirmed: info.yn }]);
const isCoverOrLimit = group => group === 'cover' || group === 'limit';

function guardDetail(ctx, info) {
  const { form } = ctx;
  if (form.negationMissing) return 'negation_signal_missing';
  if (form.negation) return 'negation_question';
  if (ctx.itemNegated) return 'negation_item_text';
  const { P } = info;
  if (info.group === 'exclusion' && P !== null && P.status === 'covered') return 'waiver_status';
  if (info.group === 'exclusion' && P !== null && P.status === 'optional_addon') return 'buyback_status';
  if (P !== null && Array.isArray(P.exceptions) && P.exceptions.length > 0) return 'exception_list';
  if (P !== null && Array.isArray(P.guardFlags) && P.guardFlags.length > 0) {
    const name = `guard_flag_${String(P.guardFlags[0])}`;
    return GUARD_DETAILS.includes(name) ? name : 'guard_flags_unseen';
  }
  if (P !== null && P.trust === 'reviewed' && !Array.isArray(P.guardFlags)) return 'guard_flags_unseen';
  return null;
}

function unverifiedDetail(info) {
  const { D } = info;
  if (D.type === 'product') {
    if (!isReviewed(D)) return D.entry.trust === 'unknown' ? 'read_unknown' : 'read_unverified';
    return D.entry.plainAnswer !== true ? 'reviewed_not_plain' : 'status_not_derived';
  }
  if (D.entry.status === 'reviewed_reference') return 'schedule_reference';
  if (D.entry.sourceTier === 'ida_wording') return 'schedule_insurer';
  return 'schedule_uncited';
}

function conflictDetail(info) {
  if (info.S.some(entry => entry.status === 'conflicting')) return 'schedule_conflicting';
  if (info.P !== null && info.P.trust === 'conflicting') return 'term_conflicting';
  if (info.scheduleSrcs.length >= 2) {
    const readings = info.scheduleSrcs.map(src => info.reading(src));
    for (let a = 0; a < readings.length; a += 1) {
      for (let b = a + 1; b < readings.length; b += 1) if (!sameValue(readings[a], readings[b])) return 'sibling_slots';
    }
  }
  if (info.productSrc !== null) {
    const productReading = info.reading(info.productSrc);
    const differs = info.scheduleSrcs.some(src => src.entry.status === 'extracted_unverified' && src.entry.sourceTier === 'own_pdf'
      && !sameValue(info.reading(src), productReading));
    if (differs) return 'schedule_vs_term';
  }
  return null;
}

function conditionReason(conditions) {
  const first = conditions[0];
  if (typeof first === 'string') {
    const name = TERM_CONDITION_KEYS.find(key => first.startsWith(`${key}:`) || first.startsWith(`${key}=`));
    if (name) return `limit_needs_${name}`;
  }
  return 'limit_needs_condition';
}

// Predicates keyed by ROWS id. Each returns null (does not fire) or { verdict, reason, detail, values, gaps }.
const PREDICATES = {
  R1(ctx, info) {
    const detail = conflictDetail(info);
    return detail === null ? null : hit('depends', 'conflict', detail);
  },
  R2(ctx, info) {
    const detail = guardDetail(ctx, info);
    if (detail === null) return null;
    const gaps = detail === 'guard_flags_unseen' || detail === 'negation_signal_missing' ? [detail] : [];
    return hit('depends', 'guarded', detail, { gaps });
  },
  R3(ctx, info) {
    if (info.D === null || info.yn) return null;
    const detail = unverifiedDetail(info);
    return hit('depends', 'unverified', detail, { gaps: detail === 'schedule_uncited' ? ['schedule_uncited'] : [] });
  },
  R4: () => null,
  R5(ctx, info) {
    return ctx.form.ask === 'is_covered' && info.group === 'exclusion' && info.yn && info.st === 'not_covered' ? hit('no', 'excluded') : null;
  },
  R6(ctx, info) {
    if (ctx.form.ask !== 'is_covered' || !info.yn || info.st !== 'optional_addon') return null;
    const { addOnsSectionRead: read, addOnsOpted: opted } = isObject(ctx.record.holdingFacts) ? ctx.record.holdingFacts : {};
    const sectionRead = isObject(read) && read.status === 'user_confirmed' && read.value === true;
    const none = isObject(opted) && opted.status === 'user_confirmed' && Array.isArray(opted.value) && opted.value.length === 0;
    return sectionRead && none ? hit('no', 'addon_not_bought') : null;
  },
  R7(ctx, info) {
    return info.st === 'optional_addon' || (info.P !== null && info.P.status === 'optional_addon') ? hit('depends', 'addon_unknown') : null;
  },
  R8a(ctx, info) {
    const required = REQUIRED_WAIT[info.key];
    if (ctx.form.ask !== 'is_covered' || !required) return null;
    const wait = analyse(ctx, required);
    if (wait.D === null) return hit('depends', 'wait_not_read');
    const noLength = wait.st === 'not_stated' || (wait.st === 'covered_after_wait' && wait.nv.n === 0);
    return !wait.yn && noLength ? hit('depends', 'wait_not_read') : null;
  },
  R8(ctx, info) {
    if (ctx.form.ask !== 'is_covered') return null;
    const outcome = evaluateWaits(ctx, info.key);
    if (outcome === null) return null;
    const gaps = outcome.detail === 'anchor_missing' || outcome.detail === 'wait_unverified' ? [outcome.detail] : [];
    return hit('depends', outcome.reason, outcome.detail, { values: outcome.values, gaps });
  },
  R8p(ctx) {
    if (ctx.form.ask !== 'is_covered') return null;
    const unknownList = member => !isObject(member) || !Array.isArray(member.listedConditionIds);
    const listed = ctx.members.length === 0 || ctx.members.some(member => unknownList(member) || member.listedConditionIds.length > 0);
    if (!listed) return null;
    const unknown = ctx.members.length === 0 || ctx.members.some(unknownList);
    return hit('depends', 'ped_listed', null, { gaps: unknown ? ['ped_list_unknown'] : [] });
  },
  R9(ctx, info) {
    if (info.P === null || !Array.isArray(info.P.conditions) || info.P.conditions.length === 0) return null;
    return hit('depends', conditionReason(info.P.conditions), null, { gaps: ['conditions_untyped'] });
  },
  R9s(ctx, info) {
    if (ctx.form.ask !== 'is_covered' || !isCoverOrLimit(info.group) || !info.yn || !COVERED_STATUSES.includes(info.st)) return null;
    const share = shareState(ctx);
    ctx.shareClear = share.clear;
    return share.clear ? null : hit('depends', 'covered_with_share', null, { values: share.values });
  },
  R9n(ctx, info) {
    return isCoverOrLimit(info.group) && info.yn && COVERED_STATUSES.includes(info.st) && !ctx.itemIsTerm ? hit('depends', 'category_not_item') : null;
  },
  R9a(ctx, info) {
    if (!isCoverOrLimit(info.group) || !info.yn || info.st !== 'covered_with_limit' || !ctx.form.amountNamed) return null;
    return hit('depends', 'limit_vs_amount', 'amount_named', { values: limitValue(info) });
  },
  R9f(ctx, info) {
    if (!isCoverOrLimit(info.group) || !info.yn || info.st !== 'covered_with_limit' || !ctx.form.fullAsk) return null;
    return hit('depends', 'limit_vs_amount', 'full_ask', { values: limitValue(info) });
  },
  R10(ctx, info) {
    if (ctx.form.ask !== 'is_covered' || !isCoverOrLimit(info.group) || !info.yn || info.st !== 'covered_with_limit') return null;
    return hit('yes', 'covered_limit', null, { values: limitValue(info) });
  },
  R11(ctx, info) {
    if (ctx.form.ask !== 'is_covered' || !isCoverOrLimit(info.group) || !info.yn || info.st !== 'covered' || !ctx.itemIsTerm) return null;
    return hit('yes', 'covered');
  },
  R12(ctx, info) {
    return COVERED_STATUSES.includes(info.st) && !ctx.itemIsTerm ? hit('depends', 'category_not_item') : null;
  },
  RV(ctx, info) {
    if (!VALUE_ASKS.includes(ctx.form.ask) || !info.yn) return null;
    const { st, nv, group } = info;
    if (group === 'share') {
      if (st === 'covered_with_limit' && nv.kind === 'amount') return hit('stated', 'value_stated', 'share_amount', { values: statedValue(info) });
      if (st === 'covered_with_limit' && nv.kind.startsWith('percent')) return hit('stated', 'value_stated', 'share_percent', { values: statedValue(info) });
      if (st === 'covered') return hit('stated', 'value_stated', 'share_none');
      return null;
    }
    if (group === 'wait') {
      if (st !== 'covered_after_wait') return null;
      return nv.n > 0 ? hit('stated', 'value_stated', 'wait_value', { values: statedValue(info) }) : hit('stated', 'value_stated', 'wait_none');
    }
    if (isCoverOrLimit(group) && st === 'covered_with_limit') {
      const share = shareState(ctx);
      ctx.shareClear = share.clear;
      return hit('stated', 'value_stated', 'limit_value', { values: [...statedValue(info), ...share.values] });
    }
    if (group === 'limit' && st === 'covered') return hit('stated', 'value_stated', 'limit_none');
    if (group === 'admin' && st === 'covered_with_limit') return hit('stated', 'value_stated', 'admin_value', { values: statedValue(info) });
    return null;
  },
  R13(ctx, info) {
    return info.D === null || info.st === 'not_stated' ? hit('depends', 'not_stated', null, { gaps: ['no_term_row'], incomplete: true }) : null;
  },
  R14: () => hit('depends', 'no_rule'),
};

function citationsOf(info) {
  if (info.D === null || !isObject(info.D.entry.citation)) return [];
  const { citation } = info.D.entry;
  const page = citation.pageNumber ?? citation.page;
  const source = info.D.type === 'schedule' ? 'schedule' : (isReviewed(info.D) ? 'reviewed' : 'read');
  return [{
    termKey: info.key, source, page: Number.isSafeInteger(page) ? page : null,
    quote: typeof citation.quote === 'string' ? citation.quote : null,
    documentSha256: typeof citation.documentSha256 === 'string' ? citation.documentSha256 : null,
  }];
}

function decideTerm(ctx, key) {
  ctx.share = null;
  ctx.shareClear = null;
  const info = analyse(ctx, key);
  const gaps = [];
  if (info.D !== null && info.D.type === 'product' && isReviewed(info.D)) gaps.push('reviewed_status_derived');
  if (info.group === 'exclusion' && info.D !== null && (info.D.type === 'schedule' || isReviewed(info.D))) gaps.push('exclusion_unclear');
  let fired = null;
  let row = 'R14';
  for (const { id } of ROWS) {
    fired = PREDICATES[id](ctx, info);
    if (fired !== null) { row = id; break; }
  }
  return {
    termKey: key, verdict: fired.verdict, reason: fired.reason, row, detail: fired.detail, complete: fired.incomplete !== true,
    source: sourceLabel(info.D), status: info.st, values: fired.values, gaps: [...gaps, ...fired.gaps], citations: citationsOf(info),
    shareClear: ctx.shareClear,
  };
}

// ---- output ----------------------------------------------------------------------------------------------------------------

function shell(overrides) {
  return {
    engineVersion: DECIDE_VERSION, tableVersion: DECISION_TABLE_VERSION, holdingId: null, ask: null, verdict: 'depends', reason: 'form_invalid',
    row: 'P01', detail: null, complete: false, termKeys: [], terms: [], values: [], shareClear: null, citations: [], pages: [], quotes: [], gaps: [], notes: [], waits: [], shares: [],
    member: { asked: null, resolvedCount: 0 }, ...overrides,
  };
}

function holdingIdOf(record) {
  try { return isObject(record) && typeof record.holdingId === 'string' ? record.holdingId : null; } catch { return null; }
}

const stop = (row, reason, base) => deepFreeze(shell({ ...base, row, reason }));

function combineTerms(results) {
  const values = results.flatMap(term => term.values);
  const citations = results.flatMap(term => term.citations);
  const gaps = [...new Set(results.flatMap(term => term.gaps))].sort();
  const complete = results.every(term => term.complete);
  const shareFlags = results.map(term => term.shareClear).filter(flag => flag !== null);
  const shareClear = shareFlags.length === 0 ? null : shareFlags.every(Boolean);
  const first = results.find(term => term.verdict === 'depends');
  let head;
  if (results.length === 1) head = results[0];
  else if (first) head = first;
  else if (results.every(term => term.verdict === results[0].verdict)) head = { ...results[0], row: 'H01', detail: null };
  else head = { verdict: 'depends', reason: 'mixed_terms', row: 'H01', detail: null };
  return { head, values, citations, gaps, complete, shareClear };
}

// W3e option (b): an exclusion the policy prints in the IRDAI standard words is reported as a cited note, never as a verdict. Notes are
// computed after every verdict field and feed none of them; a missing or malformed standardClauses list counts as no notes. FOR LEGAL REVIEW.
function standardNotes(rec, termKeys) {
  const clauses = rec.product.standardClauses;
  if (!Array.isArray(clauses)) return [];
  return clauses
    .filter(clause => isObject(clause) && typeof clause.termKey === 'string' && termKeys.includes(clause.termKey))
    .map(clause => ({ kind: 'standard_exclusion', termKey: clause.termKey, code: clause.code, page: clause.pageNumber, quote: clause.quote, documentSha256: clause.documentSha256 }));
}

// A failure while tracing must never change the verdict: the whole answer would otherwise fall to the P01 stop row.
function safeWaitTrace(ctx, termKeys) {
  try { return waitTrace(ctx, termKeys); } catch { return []; }
}

function safeShareTrace(ctx) {
  try { return shareTrace(ctx); } catch { return []; }
}

function run(form, record, today) {
  const base = { holdingId: holdingIdOf(record) };
  const read = readForm(form);
  const rec = readRecord(record);
  if (read === null || rec === null) return stop('P01', 'form_invalid', base);
  const members = rec.members.filter(member => isObject(member) && member.state !== 'not_on_policy');
  const named = MEMBER_RELATIONSHIPS.includes(read.member);
  const resolved = named ? members.filter(member => member.relationToOwner === read.member) : members;
  const known = { ...base, ask: read.ask, termKeys: [...read.termKeys], member: { asked: read.member, resolvedCount: resolved.length } };
  if (!ASKS_HANDLED.includes(read.ask) || read.confidence === 'low' || read.termKeys.length === 0) return stop('P02', 'ask_not_handled', known);
  if (!validToday(today)) return stop('P03', 'bad_today', known);
  if (rec.complete !== true) return stop('P04', 'record_incomplete', known);
  const allowed = ASK_TERM_GROUPS[read.ask];
  if (read.termKeys.some(key => !allowed.includes(GROUP_OF.get(key)))) return stop('P05', 'ask_term_mismatch', known);
  if (named && resolved.length === 0) return stop('P06', 'member_not_on_holding', known);
  if (named && resolved.length > 1) return stop('P06', 'member_ambiguous', known);

  const normalised = normaliseText(read.item.text);
  const ctx = {
    form: read, record: rec, today, members: resolved, analysed: new Map(), share: null, shareClear: null, text: normalised,
    itemNegated: holdsNegation(normalised), itemIsTerm: read.item.category === 'none' && read.item.text === '',
  };
  const results = read.termKeys.map(key => decideTerm(ctx, key));
  const combined = combineTerms(results);
  return deepFreeze(shell({
    ...known, verdict: combined.head.verdict, reason: combined.head.reason, row: combined.head.row, detail: combined.head.detail, complete: combined.complete,
    terms: results.map(({ termKey, verdict, reason, row, detail, source, status }) => ({ termKey, verdict, reason, row, detail, source, status })),
    values: combined.values.map(value => ({ ...value })), shareClear: combined.shareClear,
    citations: combined.citations.map(citation => ({ ...citation })),
    pages: combined.citations.map(citation => citation.page).filter(page => page !== null),
    quotes: combined.citations.map(citation => citation.quote).filter(quote => quote !== null), gaps: combined.gaps,
    notes: standardNotes(rec, read.termKeys),
    waits: read.ask === 'is_covered' ? safeWaitTrace(ctx, read.termKeys) : [],
    shares: read.ask === 'is_covered' ? safeShareTrace(ctx) : [],
  }));
}

/** Pure; never throws (P16). today = the IST civil date 'YYYY-MM-DD', passed in by the caller. */
export function decide(form, record, today) {
  try {
    return run(form, record, today);
  } catch {
    return stop('P01', 'form_invalid', { holdingId: holdingIdOf(record) });
  }
}
