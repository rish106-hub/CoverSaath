import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPolicyRecord } from '../src/features/policy-record/build-record.js';
import { decide } from '../src/features/policy-record/decide.js';
import { fillQuestionForm } from '../src/features/policy-record/question-form.js';
import { REASON_CODES } from '../src/features/policy-record/decision-table.js';
import {
  cellFromDecide, buildCompareCard, DEPENDS_NOT_READ, DEPENDS_KEPT, YES_NO_REASONS,
} from '../src/features/policy-record/compare-card.js';
import {
  POLICY_COMPARE_CARD_CONTRACT, COMPARE_CARD_CELL_STATES, COMPARE_CARD_ROW_IDS, COMPARE_CARD_BASIS_TEXT, COMPARE_CARD_NOTE_KINDS,
  renderCompareLead, validatePolicyCompareCard,
} from '../src/contracts/index.js';
import { createCardInputs } from '../src/backend/services/card-inputs.js';
import { beginCardShadow, finishCardShadow, cardShadowEnabled, CARD_SHADOW_CODES } from '../src/backend/services/chat-card-shadow.js';
import { packCacheKey } from '../src/backend/services/reference-data-port.js';

// CARD-D1 eval rows (docs/build/evals/CARD-D1.md, rows G1-G16 and E01-E27). One test per row; the test name starts with the row id.
// Real-engine rows build records with buildPolicyRecord and run the real decide (never injecting guardFlags). Mapper rows feed frozen synthetic
// decide-result objects. Synthetic ids and quotes only; no database, no network.

const TODAY = '2026-12-22';
const ON = Object.freeze({ CHAT_CARD_SHADOW_ENABLED: 'true' });
const SHA_A = 'a'.repeat(64);
const SELF_MEMBER = Object.freeze({
  id: 'hm-syn-1', memberId: 'mem-syn-1', state: 'confirmed', source: 'read', relationPrinted: 'self', relationToOwner: 'self', insuredSince: '2020-01-01',
  ageBand: null, listedConditions: { ids: [], raw: [] }, page: 1,
});
const NO_VALUE = Object.freeze({ kind: 'none', n: null, unit: 'none', per: null });
const EVENT_KEYS = ['event', 'version', 'cardCode', 'mode', 'columns', 'yes', 'no', 'depends', 'notRead', 'wording', 'confirmed', 'lead', 'ms'];
const BANNED = /\b(buy|buying|switch|switching|should|better|best|recommend\w*|choose|choosing|prefer\w*|worse|cheaper|advise|advice|suggest\w*|pick|use)\b/i;

let serial = 0;
const memoryRow = (factKey, value, tier, status, extra = {}) => ({
  id: `r${String((serial += 1)).padStart(6, '0')}`, factKey, scopeKey: '', tier, status, value, alternatives: [], captureMethod: null, resolvesFactIds: [], ...extra,
});
const confirmed = (factKey, value) => memoryRow(factKey, value, 'user_declaration', 'user_confirmed', { captureMethod: 'reading_confirm' });
const printed = (factKey, value) => memoryRow(factKey, value, 'own_pdf', 'extracted_unverified');
const termRead = (termKey, { reviewed = false } = {}) => ({
  fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false,
  terms: [{
    termKey, source: reviewed ? 'reviewed' : 'read', trust: reviewed ? 'reviewed' : 'extracted_unverified', plainAnswer: reviewed, status: reviewed ? null : 'covered',
    value: NO_VALUE, conditions: [], exceptions: [], scopeNote: null, citation: { pageNumber: 4, quote: 'SYN quote text twelve+ chars', documentSha256: SHA_A },
  }],
});
const inputOf = (id, { facts = [], productTerms = null } = {}) => ({ holding: { id }, memoryFacts: facts, members: [SELF_MEMBER], productTerms });

// The real chain: question text -> form -> per-holding record -> decide -> card.
function realRun(message, holdings) {
  const filled = fillQuestionForm(message);
  assert.equal(filled.reason, null, message);
  const holdingIds = holdings.map(([id]) => id);
  const results = holdings.map(([id, options]) => decide(filled.form, buildPolicyRecord(inputOf(id, options)), TODAY));
  return { filled, holdingIds, results, card: buildCompareCard({ form: filled.form, results, holdingIds }) };
}
const coveredCells = card => card.rows[0].cells;

// A synthetic decide result shaped like decide.js:576-582.
const fake = (over = {}) => ({
  engineVersion: 'decide/v2', tableVersion: 'decision-table/v2', holdingId: 'h-syn-a', ask: 'is_covered', verdict: 'yes', reason: 'covered', row: 'R11', detail: null, complete: true,
  termKeys: ['cover.daycare'], terms: [{ termKey: 'cover.daycare', verdict: 'yes', reason: 'covered', row: 'R11', detail: null, source: 'schedule_confirmed', status: 'covered' }],
  values: [], shareClear: null, citations: [], pages: [], quotes: [], gaps: [], member: { asked: 'unspecified', resolvedCount: 1 }, ...over,
});
const withSource = source => ({ terms: [{ termKey: 'cover.daycare', verdict: 'yes', reason: 'covered', row: 'R11', detail: null, source, status: 'covered' }] });
const cite = (over = {}) => ({ termKey: 'cover.daycare', source: 'reviewed', page: 7, quote: 'SYN quote of forty characters exactly ok', documentSha256: 'b'.repeat(64), ...over });
const FORM = Object.freeze({ ask: 'is_covered', term_keys: ['cover.daycare'], member: 'unspecified' });
const mapped = (result, holdingId = 'h-syn-a') => cellFromDecide(result, 0, holdingId);

// Hand-made valid card for the validator and lead rows: states per column, user_confirmed basis for yes/no.
function manualCard(states) {
  const columns = states.map((_, index) => ({ index, holdingId: `h-syn-${index}`, label: states.length === 1 ? 'Your policy' : `Policy ${index + 1}` }));
  const cell = (state, index, reason) => ({
    column: index, state, reason, basis: state === 'yes' || state === 'no' ? 'user_confirmed' : null, citation: null, note: null,
  });
  const single = states.length === 1;
  const ids = single ? [COMPARE_CARD_ROW_IDS[0]] : COMPARE_CARD_ROW_IDS;
  const rows = ids.map(id => ({ id, cells: states.map((state, index) => (id === 'covered_excluded' ? cell(state, index, 'covered') : cell('not_read', index, 'row_not_built'))) }));
  const card = { contract: POLICY_COMPARE_CARD_CONTRACT, mode: single ? 'single' : 'compare', engineVersion: 'decide/v2', question: { ask: 'is_covered', termKeys: ['cover.daycare'], member: 'unspecified' }, columns, rows, lead: null, legalReview: true };
  card.lead = renderCompareLead(card);
  return card;
}
const clone = value => JSON.parse(JSON.stringify(value));

// ---- shadow harness helpers ----
const portOf = (inputsFor, { capMs } = {}) => {
  const calls = [];
  return { calls, ...(capMs ? { capMs } : {}), async load(args) { calls.push(args); return inputsFor(args.holdingIds); } };
};
async function shadowRun({ message = 'Is day care covered in both policies?', env = ON, holdingIds = ['h-syn-a', 'h-syn-b'], cardInputs, mayReadFacts = true, capMs } = {}) {
  const events = [];
  const shadow = beginCardShadow({ env, message });
  const returned = await finishCardShadow(shadow, {
    onEvent: event => events.push(event), clock: () => new Date('2026-12-22T06:00:00Z'), cardInputs, householdId: 'household-syn', adultId: 'adult-syn',
    mayReadFacts, holdingIds, ...(capMs ? { capMs } : {}),
  });
  return { events, returned };
}
const confirmedDayCare = ids => ids.map(id => inputOf(id, { facts: [confirmed('day_care_covered', { value: true })] }));

// ================= guards (G) =================

test('G1: no household-level answer field', () => {
  const card = clone(manualCard(['yes', 'yes']));
  card.verdict = 'yes';
  assert.ok(validatePolicyCompareCard(card).errors.includes('keys'));
  const { card: built } = realRun('Is day care covered in both policies?', [['h-syn-a', { facts: [confirmed('day_care_covered', { value: true })] }], ['h-syn-b']]);
  assert.equal(Object.hasOwn(built, 'verdict'), false);
  assert.equal(Object.hasOwn(built, 'answer'), false);
});

test('G2: one policy yes never becomes the lead for all', () => {
  const lead = renderCompareLead(manualCard(['yes', 'not_read']));
  assert.equal(lead.text, 'Policy 1 says this is covered. Policy 2 is not read yet; check with the insurer.');
  assert.doesNotMatch(lead.text, /Policy 1 and Policy 2 say/);
});

test('G3: wording yes needs a page', () => {
  const cell = mapped(fake({ ...withSource('reviewed'), citations: [] }));
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'no_citation']);
});

test('G4: incomplete yes is never shown', () => {
  const cell = mapped(fake({ complete: false }));
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'not_complete']);
});

test('G5: printed-but-unconfirmed schedule is never yes', () => {
  const cell = mapped(fake(withSource('schedule_printed')));
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'basis_unknown']);
});

test('G6: a confirmed not-covered answer is never shown as depends', () => {
  const run = realRun('Is maternity covered?', [['h-syn-a', { facts: [confirmed('maternity_covered', { value: false })] }]]);
  assert.equal(run.results[0].verdict, 'depends');
  assert.equal(run.results[0].reason, 'wait_not_read');
  assert.deepEqual([coveredCells(run.card)[0].state, coveredCells(run.card)[0].reason], ['not_read', 'cover_says_not']);
});

test('G7: unchecked guard flags never show depends', () => {
  const cell = mapped(fake({ verdict: 'depends', reason: 'guarded', row: 'R2', detail: 'guard_flags_unseen' }));
  assert.equal(cell.state, 'not_read');
});

test('G8: results in another order than the columns give holding_mismatch', () => {
  const results = [fake({ holdingId: 'h-syn-b' }), fake({ holdingId: 'h-syn-a' })];
  const card = buildCompareCard({ form: FORM, results, holdingIds: ['h-syn-a', 'h-syn-b'] });
  assert.deepEqual(coveredCells(card).map(cell => [cell.state, cell.reason]), [['not_read', 'holding_mismatch'], ['not_read', 'holding_mismatch']]);
});

test('G9: an unknown future reason or verdict stays not_read', () => {
  assert.equal(mapped(fake({ verdict: 'depends', reason: 'zzz_new', terms: fake().terms })).state, 'not_read');
  assert.equal(mapped(fake({ verdict: 'stated', reason: 'value_stated' })).state, 'not_read');
});

test('G10: a long quote is never cut', () => {
  const cell = mapped(fake({ ...withSource('reviewed'), citations: [cite({ quote: 'x'.repeat(190) })] }));
  assert.equal(cell.state, 'yes');
  assert.equal(cell.citation.quote, null);
  assert.equal(cell.citation.quoteOmitted, true);
  assert.equal(cell.citation.page, 7);
});

test('G11: the lead text cannot be edited', () => {
  const card = clone(manualCard(['yes', 'yes']));
  card.lead.text = card.lead.text.replace('say', 'sey');
  assert.ok(validatePolicyCompareCard(card).errors.includes('lead_mismatch'));
});

test('G12: no read grant, the loader is never called', async () => {
  const port = portOf(confirmedDayCare);
  const { events } = await shadowRun({ cardInputs: port, mayReadFacts: false });
  assert.equal(port.calls.length, 0);
  assert.equal(events[0].cardCode, 'no_read_grant');
});

test('G13: another household link gives no product terms', async () => {
  let termCalls = 0;
  const inputs = createCardInputs({
    memoryFacts: { listCurrent: async () => ({ facts: [] }) }, holdingMemberRepository: { list: async () => ({ members: [] }) },
    fssHandoffs: { linkFor: async () => ({ householdId: 'household-other', versionId: 'v-syn-1' }) },
    referenceCache: { get: async () => { throw new Error('must not read the cache'); } },
    productTerms: { productTermsFor: async () => { termCalls += 1; return {}; } },
  });
  const [loaded] = await inputs.load({ householdId: 'household-syn', adultId: 'adult-syn', holdingIds: ['h-syn-a'] });
  assert.equal(termCalls, 0);
  assert.equal(loaded.productTerms, null);
});

test('G14: six holdings give no partial card', async () => {
  const port = portOf(confirmedDayCare);
  const { events } = await shadowRun({ cardInputs: port, holdingIds: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] });
  assert.equal(events[0].cardCode, 'holdings_over_cap');
  assert.equal(events[0].mode, null);
  assert.equal(port.calls.length, 0);
});

test('G15: a not-a-cover question never builds', async () => {
  const port = portOf(confirmedDayCare);
  const { events } = await shadowRun({ message: 'Is knee replacement covered?', cardInputs: port });
  assert.equal(events[0].cardCode, 'form_incomplete');
  assert.equal(port.calls.length, 0);
});

test('G16: the event leaks no id, quote, page or message text', async () => {
  const { events } = await shadowRun({ cardInputs: portOf(confirmedDayCare) });
  const text = JSON.stringify(events[0]);
  for (const leak of ['h-syn', 'SYN', 'household-syn', 'adult-syn', 'day care', 'page']) assert.equal(text.includes(leak), false, leak);
});

// ================= eval rows (E) =================

test('E01: day care covered in both policies fills [yes, yes] from user confirmation', () => {
  const facts = [confirmed('day_care_covered', { value: true })];
  const { card } = realRun('Is day care covered in both policies?', [['h-syn-a', { facts }], ['h-syn-b', { facts }]]);
  assert.deepEqual(coveredCells(card).map(cell => [cell.state, cell.basis]), [['yes', 'user_confirmed'], ['yes', 'user_confirmed']]);
  assert.deepEqual(card.lead, { templateId: 'ce_parts', text: 'Policy 1 and Policy 2 say this is covered.' });
  assert.equal(COMPARE_CARD_BASIS_TEXT.user_confirmed, 'You confirmed this');
});

test('E02: maternity with one confirmed and one unread policy', () => {
  const { card } = realRun('Is maternity covered in both policies?', [['h-syn-a', { facts: [confirmed('maternity_covered', { value: true })] }], ['h-syn-b']]);
  assert.deepEqual(coveredCells(card).map(cell => [cell.state, cell.reason]), [['depends', 'wait_not_read'], ['not_read', 'no_text']]);
  assert.equal(card.lead.text, 'For Policy 1, it depends on a condition. Policy 2 is not read yet; check with the insurer.');
});

test('E03: ambulance with one holding gives a single card with a yes', () => {
  const { card } = realRun('Is ambulance covered?', [['h-syn-a', { facts: [confirmed('ambulance_limit', { amountMinor: 300000, currency: 'INR' })] }]]);
  assert.equal(card.mode, 'single');
  assert.equal(card.rows.length, 1);
  assert.deepEqual([coveredCells(card)[0].state, coveredCells(card)[0].reason], ['yes', 'covered_limit']);
  assert.equal(card.lead.templateId, 'ce_single_yes');
});

test('E04: an own-PDF reading that is not confirmed stays not_read', () => {
  const { card } = realRun('Is day care covered?', [['h-syn-a', { facts: [printed('day_care_covered', { value: true })] }]]);
  assert.deepEqual([coveredCells(card)[0].state, coveredCells(card)[0].reason], ['not_read', 'unverified']);
});

test('E05: a reviewed product term stays not_read while guard flags are unseen (decide/v2 and v3)', () => {
  const { card, results } = realRun('Is day care covered?', [['h-syn-a', { productTerms: termRead('cover.daycare', { reviewed: true }) }]]);
  assert.match(results[0].engineVersion, /^decide\/v[23]$/);
  assert.deepEqual([coveredCells(card)[0].state, coveredCells(card)[0].reason], ['not_read', 'guarded']);
});

test('E06: a machine-read product term stays not_read (decide/v2 and v3)', () => {
  const { card, results } = realRun('Is day care covered?', [['h-syn-a', { productTerms: termRead('cover.daycare') }]]);
  assert.match(results[0].engineVersion, /^decide\/v[23]$/);
  assert.deepEqual([coveredCells(card)[0].state, coveredCells(card)[0].reason], ['not_read', 'unverified']);
});

test('E07: a policy with no link and no rows is an empty cell and the card stays valid', () => {
  const { card } = realRun('Is day care covered in both policies?', [['h-syn-a', { facts: [confirmed('day_care_covered', { value: true })] }], ['h-syn-b']]);
  assert.deepEqual([coveredCells(card)[1].state, coveredCells(card)[1].reason], ['not_read', 'no_text']);
  assert.equal(coveredCells(card)[0].state, 'yes');
  assert.equal(validatePolicyCompareCard(card).valid, true);
});

test('E08: a confirmed "not covered" never says yes', () => {
  const { card } = realRun('Is maternity covered?', [['h-syn-a', { facts: [confirmed('maternity_covered', { value: false })] }]]);
  assert.deepEqual([coveredCells(card)[0].state, coveredCells(card)[0].reason], ['not_read', 'cover_says_not']);
});

test('E09: forged yes inputs are refused by the mapper', () => {
  assert.equal(mapped(fake({ ...withSource('reviewed'), citations: [] })).reason, 'no_citation');
  assert.equal(mapped(fake({ complete: false })).reason, 'not_complete');
  assert.equal(mapped(fake(withSource('schedule_printed'))).reason, 'basis_unknown');
});

test('E10: two columns [yes, not_read] carry no household verdict', () => {
  const { card } = realRun('Is day care covered in both policies?', [['h-syn-a', { facts: [confirmed('day_care_covered', { value: true })] }], ['h-syn-b']]);
  assert.equal(Object.hasOwn(card, 'verdict'), false);
  assert.equal(card.lead.text, 'Policy 1 says this is covered. Policy 2 is not read yet; check with the insurer.');
});

test('E11: a post-w3e no with a wording citation keeps the citation', () => {
  const noResult = fake({ holdingId: 'h-syn-b', verdict: 'no', reason: 'excluded', row: 'R5', ...withSource('regulator'), citations: [cite()] });
  const card = buildCompareCard({ form: FORM, results: [fake(), noResult], holdingIds: ['h-syn-a', 'h-syn-b'] });
  const cell = coveredCells(card)[1];
  assert.deepEqual([cell.state, cell.basis, cell.citation.page, cell.citation.quote.length], ['no', 'wording', 7, 40]);
  assert.equal(card.lead.text, 'Policy 1 says this is covered. Policy 2 says this is not covered.');
});

test('E12: an out-of-range quote is dropped whole, state and page kept', () => {
  for (const quote of ['x'.repeat(190), 'x'.repeat(11)]) {
    const cell = mapped(fake({ ...withSource('reviewed'), citations: [cite({ quote })] }));
    assert.deepEqual([cell.state, cell.citation.quote, cell.citation.quoteOmitted, cell.citation.page], ['yes', null, true, 7]);
  }
});

test('E13: lead choice by shape', () => {
  assert.equal(renderCompareLead(manualCard(['depends'])).templateId, 'ce_single_depends');
  assert.equal(renderCompareLead(manualCard(['not_read', 'not_read'])), null);
  assert.equal(renderCompareLead(manualCard(['not_read'])), null);
  assert.equal(renderCompareLead(manualCard(['no', 'depends', 'not_read'])).text,
    'Policy 1 says this is not covered. For Policy 2, it depends on a condition. Policy 3 is not read yet; check with the insurer.');
});

test('E14: no read grant means zero loads and a closed code', async () => {
  const port = portOf(confirmedDayCare);
  const { events } = await shadowRun({ cardInputs: port, mayReadFacts: false });
  assert.equal(port.calls.length, 0);
  assert.equal(events[0].cardCode, 'no_read_grant');
});

test('E15: a link of another household means zero product-term reads and an empty column', async () => {
  let termCalls = 0;
  const cardInputs = createCardInputs({
    memoryFacts: { listCurrent: async () => ({ facts: [] }) }, holdingMemberRepository: { list: async () => ({ members: [SELF_MEMBER] }) },
    fssHandoffs: { linkFor: async () => ({ householdId: 'household-other', versionId: 'v-syn-1' }) },
    referenceCache: { get: async () => ({ fresh: true, body: { version: { versionId: 'v-syn-1' }, documents: [{ sha256: SHA_A }] } }) },
    productTerms: { productTermsFor: async () => { termCalls += 1; return termRead('cover.daycare'); } },
  });
  const { events } = await shadowRun({ cardInputs });
  assert.equal(termCalls, 0);
  assert.equal(events[0].cardCode, null);
  assert.equal(events[0].notRead, 2);
});

test('E16: a link of the same household reads product terms once with the fresh page shas', async () => {
  const calls = [];
  const cardInputs = createCardInputs({
    memoryFacts: { listCurrent: async () => ({ facts: [] }) }, holdingMemberRepository: { list: async () => ({ members: [SELF_MEMBER] }) },
    fssHandoffs: { linkFor: async () => ({ householdId: 'household-syn', versionId: 'v-syn-1' }) },
    referenceCache: { get: async key => (key === packCacheKey('pages', 'v-syn-1') ? { fresh: true, body: { version: { versionId: 'v-syn-1' }, documents: [{ sha256: SHA_A }] } } : null) },
    productTerms: { productTermsFor: async args => { calls.push(args); return termRead('cover.daycare'); } },
  });
  const [loaded] = await cardInputs.load({ householdId: 'household-syn', adultId: 'adult-syn', holdingIds: ['h-syn-a'] });
  assert.deepEqual(calls, [{ fssVersionId: 'v-syn-1', currentDocumentSha256s: [SHA_A] }]);
  assert.notEqual(loaded.productTerms, null);
  const stale = createCardInputs({
    memoryFacts: { listCurrent: async () => ({ facts: [] }) }, holdingMemberRepository: { list: async () => ({ members: [] }) },
    fssHandoffs: { linkFor: async () => ({ householdId: 'household-syn', versionId: 'v-syn-1' }) },
    referenceCache: { get: async () => ({ fresh: false, body: { version: { versionId: 'v-syn-1' }, documents: [{ sha256: SHA_A }] } }) },
    productTerms: { productTermsFor: async () => { throw new Error('must not be called on a stale cache'); } },
  });
  assert.equal((await stale.load({ householdId: 'household-syn', adultId: 'adult-syn', holdingIds: ['h-syn-a'] }))[0].productTerms, null);
});

test('E17: more than five holdings refuse the card', async () => {
  const { events } = await shadowRun({ cardInputs: portOf(confirmedDayCare), holdingIds: ['a', 'b', 'c', 'd', 'e', 'f'] });
  assert.equal(events[0].cardCode, 'holdings_over_cap');
  assert.equal(buildCompareCard({ form: FORM, results: new Array(6).fill(fake()), holdingIds: ['a', 'b', 'c', 'd', 'e', 'f'] }), null);
});

test('E18: an incomplete form never loads', async () => {
  for (const message of ['Is knee replacement covered?', 'Which policy covers maternity?']) {
    const port = portOf(confirmedDayCare);
    const { events } = await shadowRun({ message, cardInputs: port });
    assert.equal(events[0].cardCode, 'form_incomplete', message);
    assert.equal(port.calls.length, 0, message);
  }
});

test('E19: every reason code under every verdict maps into the closed state list', () => {
  for (const reason of REASON_CODES) {
    for (const verdict of ['yes', 'no', 'depends', 'stated']) {
      for (const source of ['schedule_confirmed', 'reviewed']) {
        const cell = mapped(fake({ verdict, reason, row: 'R9', ...withSource(source), citations: [cite()] }));
        assert.ok(COMPARE_CARD_CELL_STATES.includes(cell.state), `${reason}/${verdict}`);
        assert.ok(['yes', 'no'].includes(cell.state) ? ['yes', 'no'].includes(verdict) : true, `${reason}/${verdict}`);
      }
    }
  }
  const union = [...DEPENDS_NOT_READ, ...DEPENDS_KEPT, ...YES_NO_REASONS];
  assert.equal(new Set(union).size, union.length);
  assert.deepEqual([...union].sort(), [...REASON_CODES].sort());
});

test('E20: results in the wrong order give holding_mismatch in both columns', () => {
  const card = buildCompareCard({ form: FORM, results: [fake({ holdingId: 'h-syn-b' }), fake({ holdingId: 'h-syn-a' })], holdingIds: ['h-syn-a', 'h-syn-b'] });
  assert.deepEqual(coveredCells(card).map(cell => cell.reason), ['holding_mismatch', 'holding_mismatch']);
});

test('E21: the validator names each broken invariant', () => {
  const base = manualCard(['yes', 'yes']);
  const errorsOf = mutate => { const card = clone(base); mutate(card); return validatePolicyCompareCard(card).errors; };
  assert.equal(validatePolicyCompareCard(base).valid, true);
  assert.ok(errorsOf(card => { card.verdict = 'yes'; }).includes('keys'));
  assert.ok(errorsOf(card => { card.lead.text += '!'; }).includes('lead_mismatch'));
  assert.ok(errorsOf(card => { card.rows[0].cells[0].basis = null; }).includes('cell_basis'));
  assert.ok(errorsOf(card => { card.rows[0].cells.pop(); }).includes('cells'));
  assert.ok(errorsOf(card => { card.rows.pop(); }).includes('row_order'));
  assert.deepEqual(validatePolicyCompareCard(null).errors, ['card_not_object']);
});

test('E22: no lead for any state combination of 1 to 3 columns holds a banned word or runs long', () => {
  const states = ['yes', 'no', 'depends', 'not_read'];
  let checked = 0;
  const walk = prefix => {
    if (prefix.length > 0) {
      const card = manualCard(prefix);
      if (card.lead !== null) {
        assert.doesNotMatch(card.lead.text, BANNED, prefix.join());
        assert.ok(card.lead.text.length <= 280, prefix.join());
      }
      assert.equal(validatePolicyCompareCard(card).valid, true, prefix.join());
      checked += 1;
    }
    if (prefix.length < 3) for (const state of states) walk([...prefix, state]);
  };
  walk([]);
  assert.equal(checked, 4 + 16 + 64);
});

test('E23: a compare card has five rows in order and rows 2 to 5 are not built', () => {
  const card = buildCompareCard({ form: FORM, results: [fake(), fake({ holdingId: 'h-syn-b' })], holdingIds: ['h-syn-a', 'h-syn-b'] });
  assert.deepEqual(card.rows.map(row => row.id), COMPARE_CARD_ROW_IDS);
  for (const row of card.rows.slice(1)) assert.ok(row.cells.every(cell => cell.state === 'not_read' && cell.reason === 'row_not_built'));
  assert.equal(Object.isFrozen(card.rows[0].cells[0]), true);
});

test('E24: only the exact string true turns the card shadow on', () => {
  for (const value of [undefined, 'false', 'TRUE', '1', ' true']) {
    const env = value === undefined ? {} : { CHAT_CARD_SHADOW_ENABLED: value };
    assert.equal(cardShadowEnabled(env), false, String(value));
    assert.equal(beginCardShadow({ env, message: 'Is day care covered?' }), null, String(value));
  }
  assert.notEqual(beginCardShadow({ env: ON, message: 'Is day care covered?' }), null);
});

test('E25: one event with the exact key list and no leak', async () => {
  const { events } = await shadowRun({ cardInputs: portOf(confirmedDayCare) });
  assert.equal(events.length, 1);
  assert.deepEqual(Object.keys(events[0]), EVENT_KEYS);
  assert.equal(events[0].event, 'chat_card_shadow');
  assert.equal(events[0].version, 'card-shadow/v1');
  assert.deepEqual([events[0].cardCode, events[0].mode, events[0].columns, events[0].yes, events[0].confirmed, events[0].lead], [null, 'compare', 2, 2, 2, 'ce_parts']);
  assert.ok(CARD_SHADOW_CODES.includes('timeout'));
});

test('E26: a failing or hanging loader is swallowed with a closed code', async () => {
  const throwing = { async load() { throw new Error('port down'); } };
  const first = await shadowRun({ cardInputs: throwing });
  assert.equal(first.returned, undefined);
  assert.equal(first.events[0].cardCode, 'inputs_failed');
  const hanging = { load: () => new Promise(() => {}) };
  const second = await shadowRun({ cardInputs: hanging, capMs: 20 });
  assert.equal(second.returned, undefined);
  assert.equal(second.events[0].cardCode, 'timeout');
  const missing = await shadowRun({ cardInputs: null });
  assert.equal(missing.events[0].cardCode, 'no_inputs');
  const wrongOrder = await shadowRun({ cardInputs: { load: async ({ holdingIds }) => holdingIds.map(id => inputOf(`${id}-x`)) } });
  assert.equal(wrongOrder.events[0].cardCode, 'inputs_failed');
  await assert.doesNotReject(finishCardShadow({ startedMs: 0, filled: null }, { onEvent: () => { throw new Error('sink down'); } }));
});

test('E27: every mapped cell carries note null and a non-null note is invalid', () => {
  const facts = [confirmed('day_care_covered', { value: true })];
  const cards = [
    realRun('Is day care covered in both policies?', [['h-syn-a', { facts }], ['h-syn-b']]).card,
    realRun('Is maternity covered?', [['h-syn-a', { facts: [confirmed('maternity_covered', { value: false })] }]]).card,
    buildCompareCard({ form: FORM, results: [fake(), fake({ holdingId: 'h-syn-b', verdict: 'no', reason: 'excluded', ...withSource('regulator'), citations: [cite()] })], holdingIds: ['h-syn-a', 'h-syn-b'] }),
  ];
  for (const card of cards) for (const row of card.rows) for (const cell of row.cells) assert.equal(cell.note, null);
  const forged = clone(cards[0]);
  forged.rows[0].cells[0].note = { kind: COMPARE_CARD_NOTE_KINDS[0] };
  assert.ok(validatePolicyCompareCard(forged).errors.includes('cell_note'));
});
