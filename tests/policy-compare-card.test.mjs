import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPolicyRecord } from '../src/features/policy-record/build-record.js';
import { decide } from '../src/features/policy-record/decide.js';
import { fillQuestionForm } from '../src/features/policy-record/question-form.js';
import { REASON_CODES } from '../src/features/policy-record/decision-table.js';
import {
  cellFromDecide, waitCellFromDecide, limitCellFromDecide, shareCellFromDecide, buildCompareCard, DEPENDS_NOT_READ, DEPENDS_KEPT, YES_NO_REASONS,
} from '../src/features/policy-record/compare-card.js';
import {
  POLICY_COMPARE_CARD_CONTRACT, COMPARE_CARD_CELL_STATES, COMPARE_CARD_ROW_IDS, COMPARE_CARD_BASIS_TEXT, COMPARE_CARD_NOTE_KINDS, COMPARE_CARD_BUILT_ROWS,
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
const inputOf = (id, { facts = [], productTerms = null, members = [SELF_MEMBER] } = {}) => ({ holding: { id }, memoryFacts: facts, members, productTerms });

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

test('E05: a reviewed product term stays not_read while guard flags are unseen (decide/v2 to v5)', () => {
  const { card, results } = realRun('Is day care covered?', [['h-syn-a', { productTerms: termRead('cover.daycare', { reviewed: true }) }]]);
  assert.match(results[0].engineVersion, /^decide\/v[2345]$/);
  assert.deepEqual([coveredCells(card)[0].state, coveredCells(card)[0].reason], ['not_read', 'guarded']);
});

test('E06: a machine-read product term stays not_read (decide/v2 to v5)', () => {
  const { card, results } = realRun('Is day care covered?', [['h-syn-a', { productTerms: termRead('cover.daycare') }]]);
  assert.match(results[0].engineVersion, /^decide\/v[2345]$/);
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

test('E23: a compare card has five rows in order, rows 3 to 5 are not built and waiting_over cells come from the mapper', () => {
  const results = [fake(), fake({ holdingId: 'h-syn-b' })];
  const card = buildCompareCard({ form: FORM, results, holdingIds: ['h-syn-a', 'h-syn-b'] });
  assert.deepEqual(card.rows.map(row => row.id), COMPARE_CARD_ROW_IDS);
  for (const row of card.rows.slice(4)) assert.ok(row.cells.every(cell => cell.state === 'not_read' && cell.reason === 'row_not_built'));
  assert.deepEqual(card.rows[1].cells, results.map((result, index) => waitCellFromDecide(result, index, ['h-syn-a', 'h-syn-b'][index])));
  assert.deepEqual(card.rows[2].cells, results.map((result, index) => limitCellFromDecide(result, index, ['h-syn-a', 'h-syn-b'][index])));
  assert.equal(card.rows[1].cells[0].reason, 'no_wait_found');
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

test('E27: every mapped cell without a printed clause carries note null and a note without a citation is invalid', () => {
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

// ================= CARD-R1: waiting_over row (docs/build/evals/CARD-R1.md rows R1-01 to R1-22) =================

const SYN_WAIT_QUOTE = 'SYN quote 24 chars here.';
const waitCitation = (over = {}) => ({ pageNumber: 7, quote: SYN_WAIT_QUOTE, documentSha256: SHA_A, ...over });
const waitTerms = ({ reviewed = true, cite = waitCitation() } = {}) => ({
  fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false,
  terms: [{
    termKey: 'wait.maternity', source: reviewed ? 'reviewed' : 'read', trust: reviewed ? 'reviewed' : 'extracted_unverified', plainAnswer: reviewed,
    status: reviewed ? null : 'covered_after_wait', value: reviewed ? { days: 730 } : { kind: 'days', n: 730, unit: 'days', per: null },
    conditions: [], exceptions: [], scopeNote: null, citation: cite,
  }],
});
const anchorFact = iso => confirmed('continuous_coverage_since', { iso });
const maternityFacts = (...facts) => [confirmed('maternity_covered', { value: true }), ...facts];
const WAIT_730 = () => confirmed('waiting_maternity', { days: 730 });
const spouseMember = since => ({ ...SELF_MEMBER, id: 'hm-syn-2', memberId: 'mem-syn-2', relationPrinted: 'spouse', relationToOwner: 'spouse', insuredSince: since });
// The first policy is the one under test; the second is an unread filler so the card is in compare mode (single mode has one row).
function waitCardOf(options) {
  const { card } = realRun('Is maternity covered?', [['h-syn-a', options], ['h-syn-b']]);
  return card;
}
const waitCell = options => waitCardOf(options).rows[1].cells[0];
const ended = (over = {}) => ({
  termKey: 'cover.maternity', waitKey: 'wait.maternity', state: 'ended', source: 'schedule_confirmed', lengthConfirmed: true, kind: 'days', n: 730, end: '2022-01-01',
  anchorConfirmed: true, citation: null, ...over,
});

test('R1-01: a confirmed wait still running is a no from the user confirmation', () => {
  const cell = waitCell({ facts: maternityFacts(WAIT_730(), anchorFact('2026-01-01')) });
  assert.deepEqual(cell, { column: 0, state: 'no', reason: 'wait_running', basis: 'user_confirmed', citation: null, note: null });
});

test('R1-02: a confirmed wait that has ended is a yes from the user confirmation', () => {
  const cell = waitCell({ facts: maternityFacts(WAIT_730(), anchorFact('2020-01-01')) });
  assert.deepEqual(cell, { column: 0, state: 'yes', reason: 'wait_ended', basis: 'user_confirmed', citation: null, note: null });
});

test('R1-03: an unread wait is not_read and stays distinguishable from an ended one', () => {
  const unread = waitCell({ facts: maternityFacts() });
  assert.deepEqual([unread.state, unread.reason], ['not_read', 'wait_not_read']);
  const endedCell = waitCell({ facts: maternityFacts(WAIT_730(), anchorFact('2020-01-01')) });
  assert.notDeepEqual([unread.state, unread.reason], [endedCell.state, endedCell.reason]);
});

test('R1-04: a member with no insured-since date is never a no', () => {
  const cell = waitCell({ facts: maternityFacts(WAIT_730(), anchorFact('2020-01-01')), members: [{ ...SELF_MEMBER, insuredSince: null }] });
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'anchor_missing']);
});

test('R1-05: a confirmed wait with only a printed start date is not read', () => {
  const cell = waitCell({ facts: maternityFacts(WAIT_730()) });
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'anchor_printed']);
});

test('R1-06: a printed (unconfirmed) wait length is not read', () => {
  const cell = waitCell({ facts: maternityFacts(printed('waiting_maternity', { days: 730 }), anchorFact('2020-01-01')) });
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'wait_unverified']);
});

test('R1-07: a Nil wait cell is not read as a length', () => {
  const cell = waitCell({ facts: maternityFacts(confirmed('waiting_maternity', { value: false }), anchorFact('2020-01-01')) });
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'wait_length_unknown']);
});

test('R1-08: a zero wait is neither yes nor no', () => {
  const cell = waitCell({ facts: maternityFacts(confirmed('waiting_maternity', { days: 0 }), anchorFact('2020-01-01')) });
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'wait_none_unclear']);
});

test('R1-09: a start date before the insured-since date is not confirmed', () => {
  const cell = waitCell({ facts: maternityFacts(WAIT_730(), anchorFact('2019-01-01')) });
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'anchor_printed']);
});

test('R1-10: a reviewed wait that has ended is a yes from the wording with its page and quote', () => {
  const cell = waitCell({ facts: maternityFacts(anchorFact('2020-01-01')), productTerms: waitTerms() });
  assert.deepEqual(cell, {
    column: 0, state: 'yes', reason: 'wait_ended', basis: 'wording', citation: { page: 7, quote: SYN_WAIT_QUOTE, quoteOmitted: false, documentSha256: SHA_A }, note: null,
  });
});

test('R1-11: a reviewed wait still running is a no from the wording', () => {
  const cell = waitCell({ facts: maternityFacts(anchorFact('2026-01-01')), productTerms: waitTerms() });
  assert.deepEqual([cell.state, cell.reason, cell.basis, cell.citation.page], ['no', 'wait_running', 'wording', 7]);
});

test('R1-12: a machine-read wait length is not read', () => {
  const cell = waitCell({ facts: maternityFacts(anchorFact('2020-01-01')), productTerms: waitTerms({ reviewed: false }) });
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'wait_unverified']);
});

test('R1-13: a reviewed wait whose citation has page 0 is not read', () => {
  const cell = waitCell({ facts: maternityFacts(anchorFact('2020-01-01')), productTerms: waitTerms({ cite: waitCitation({ pageNumber: 0 }) }) });
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'no_citation']);
});

test('R1-14: a 190-character quote is dropped whole and the page is kept', () => {
  const cell = waitCell({ facts: maternityFacts(anchorFact('2020-01-01')), productTerms: waitTerms({ cite: waitCitation({ quote: 'q'.repeat(190) }) }) });
  assert.equal(cell.state, 'yes');
  assert.deepEqual(cell.citation, { page: 7, quote: null, quoteOmitted: true, documentSha256: SHA_A });
});

test('R1-15: a day care answer with no wait data has no wait to read', () => {
  const { card } = realRun('Is day care covered in both policies?', [['h-syn-a', { facts: [confirmed('day_care_covered', { value: true })] }], ['h-syn-b']]);
  assert.deepEqual([card.rows[1].cells[0].state, card.rows[1].cells[0].reason], ['not_read', 'no_wait_found']);
});

test('R1-16: a second member whose start date is not confirmed keeps the whole cell not read', () => {
  const cell = waitCell({ facts: maternityFacts(WAIT_730(), anchorFact('2020-01-01')), members: [SELF_MEMBER, spouseMember('2025-06-01')] });
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'anchor_printed']);
});

test('R1-17: a forged ended entry from a read source is not read', () => {
  const result = fake({ ask: 'is_covered', waits: [ended({ source: 'read' })] });
  const cell = waitCellFromDecide(result, 0, 'h-syn-a');
  assert.deepEqual([cell.state, cell.reason, cell.basis, cell.citation], ['not_read', 'basis_unknown', null, null]);
});

test('R1-18: a forged entry with an unknown state is reason_unknown', () => {
  const cell = waitCellFromDecide(fake({ waits: [ended({ state: 'zzz' })] }), 0, 'h-syn-a');
  assert.deepEqual([cell.state, cell.reason], ['not_read', 'reason_unknown']);
  for (const waits of [undefined, 'ended', [null], []]) assert.equal(waitCellFromDecide(fake({ waits }), 0, 'h-syn-a').reason, 'no_wait_found');
  assert.equal(waitCellFromDecide(null, 0, 'h-syn-a').reason, 'holding_mismatch');
  assert.equal(waitCellFromDecide(fake({ row: 'P02', reason: 'ask_not_handled' }), 0, 'h-syn-a').reason, 'ask_not_handled');
  assert.equal(waitCellFromDecide(fake({ ask: 'how_much', waits: [ended()] }), 0, 'h-syn-a').reason, 'ask_not_cover');
});

test('R1-19: results swapped against the holding ids give two holding_mismatch cells', () => {
  const { results, holdingIds, filled } = realRun('Is maternity covered?', [
    ['h-syn-a', { facts: maternityFacts(WAIT_730(), anchorFact('2020-01-01')) }], ['h-syn-b', { facts: maternityFacts(WAIT_730(), anchorFact('2026-01-01')) }],
  ]);
  const card = buildCompareCard({ form: filled.form, results: [results[1], results[0]], holdingIds });
  assert.deepEqual(card.rows[1].cells.map(cell => [cell.state, cell.reason]), [['not_read', 'holding_mismatch'], ['not_read', 'holding_mismatch']]);
});

test('R1-20: the validator lets waiting_over be yes, no or not_read but never depends, and keeps other rows closed', () => {
  assert.deepEqual([...COMPARE_CARD_BUILT_ROWS], ['covered_excluded', 'waiting_over', 'limit_payable', 'user_share']);
  assert.equal(Object.isFrozen(COMPARE_CARD_BUILT_ROWS), true);
  const dependsCell = clone(manualCard(['yes', 'yes']));
  Object.assign(dependsCell.rows[1].cells[0], { state: 'depends', reason: 'wait_running' });
  assert.ok(validatePolicyCompareCard(dependsCell).errors.includes('cells'));
  const filledOther = clone(manualCard(['yes', 'yes']));
  Object.assign(filledOther.rows[4].cells[0], { state: 'yes', reason: 'covered', basis: 'user_confirmed' });
  assert.ok(validatePolicyCompareCard(filledOther).errors.includes('cells'));
  const noCitation = clone(manualCard(['yes', 'yes']));
  Object.assign(noCitation.rows[1].cells[0], { state: 'yes', reason: 'wait_ended', basis: 'wording' });
  assert.ok(validatePolicyCompareCard(noCitation).errors.includes('cell_citation'));
  const fine = clone(manualCard(['yes', 'yes']));
  Object.assign(fine.rows[1].cells[0], { state: 'no', reason: 'wait_running', basis: 'user_confirmed' });
  assert.equal(validatePolicyCompareCard(fine).valid, true);
});

test('R1-22: the lead is unchanged by the waiting_over row', () => {
  const { card } = realRun('Is maternity covered?', [
    ['h-syn-a', { facts: maternityFacts(WAIT_730(), anchorFact('2020-01-01')) }], ['h-syn-b', { facts: maternityFacts() }],
  ]);
  assert.deepEqual(card.rows[1].cells.map(cell => cell.state), ['yes', 'not_read']);
  const blanked = clone(card);
  blanked.rows[1].cells = blanked.rows[1].cells.map((cell, index) => ({ column: index, state: 'not_read', reason: 'row_not_built', basis: null, citation: null, note: null }));
  assert.deepEqual(card.lead, renderCompareLead(blanked));
  const single = realRun('Is maternity covered?', [['h-syn-a', { facts: maternityFacts(WAIT_730(), anchorFact('2020-01-01')) }]]).card;
  assert.equal(single.mode, 'single');
  assert.deepEqual(single.rows.map(row => row.id), ['covered_excluded']);
});

// ================= CARD-R2: limit_payable row (docs/build/evals/CARD-R2.md rows R2-01 to R2-27) =================

const AMBULANCE = 'Is ambulance covered?';
const ambulanceLimit = amountMinor => confirmed('ambulance_limit', { amountMinor, currency: 'INR' });
const limitRow = card => card.rows[2];
const limitPair = (message, facts, productTerms = null) => realRun(message, [['h-syn-a', { facts, productTerms }], ['h-syn-b']]);
const ambulanceTerms = ({ reviewed, value, citation = { pageNumber: 4, quote: 'SYN quote text twelve+ chars', documentSha256: SHA_A } }) => ({
  fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false,
  terms: [{
    termKey: 'cover.ambulance', source: reviewed ? 'reviewed' : 'read', trust: reviewed ? 'reviewed' : 'extracted_unverified', plainAnswer: reviewed,
    status: reviewed ? null : 'covered', value, conditions: [], exceptions: [], scopeNote: null, citation,
  }],
});
const firstCell = card => [limitRow(card).cells[0].state, limitRow(card).cells[0].reason];
// A real R2-01 decide result, the base of every forged-result row.
const limitBase = () => realRun(AMBULANCE, [['h-syn-a', { facts: [ambulanceLimit(300000)] }]]).results[0];
const forged = change => { const result = structuredClone(limitBase()); change(result); return limitCellFromDecide(result, 0, 'h-syn-a'); };
const forgedPair = cell => [cell.state, cell.reason];

test('R2-01: a confirmed ambulance limit fills the cell as yes, user_confirmed, no citation', () => {
  const { card } = limitPair(AMBULANCE, [ambulanceLimit(300000)]);
  assert.deepEqual(limitRow(card).cells[0], { column: 0, state: 'yes', reason: 'limit_confirmed', basis: 'user_confirmed', citation: null, note: null });
});

test('R2-02: a confirmed limit of zero is not read', () => {
  assert.deepEqual(firstCell(limitPair(AMBULANCE, [ambulanceLimit(0)]).card), ['not_read', 'no_limit_found']);
});

test('R2-03: a printed-only limit is not read', () => {
  assert.deepEqual(firstCell(limitPair(AMBULANCE, [printed('ambulance_limit', { amountMinor: 300000, currency: 'INR' })]).card), ['not_read', 'no_limit_found']);
});

test('R2-04: a reviewed term with a page is not read (the engine guards it)', () => {
  const terms = ambulanceTerms({ reviewed: true, value: { amountMinor: 300000 } });
  assert.deepEqual(firstCell(limitPair(AMBULANCE, [], terms).card), ['not_read', 'no_limit_found']);
});

test('R2-05: a machine-read amount term is not read', () => {
  const terms = ambulanceTerms({ reviewed: false, value: { kind: 'amount', n: 300000, unit: 'minor', per: null } });
  assert.deepEqual(firstCell(limitPair(AMBULANCE, [], terms).card), ['not_read', 'no_limit_found']);
});

test('R2-06: "in full" against a confirmed limit gives limit_vs_amount', () => {
  assert.deepEqual(firstCell(limitPair('Is ambulance covered in full?', [ambulanceLimit(300000)]).card), ['not_read', 'limit_vs_amount']);
});

test('R2-07: a confirmed plain cover fact with no limit is not read', () => {
  assert.deepEqual(firstCell(limitPair('Is day care covered?', [confirmed('day_care_covered', { value: true })]).card), ['not_read', 'no_limit_found']);
});

test('R2-08: a confirmed limit that conflicts with a reviewed term is not read', () => {
  const terms = ambulanceTerms({ reviewed: true, value: { amountMinor: 500000 } });
  assert.deepEqual(firstCell(limitPair(AMBULANCE, [ambulanceLimit(300000)], terms).card), ['not_read', 'no_limit_found']);
});

test('R2-09: the second column with no facts is not read on every card above', () => {
  const cards = [
    limitPair(AMBULANCE, [ambulanceLimit(300000)]).card,
    limitPair(AMBULANCE, [ambulanceLimit(0)]).card,
    limitPair('Is ambulance covered in full?', [ambulanceLimit(300000)]).card,
    limitPair('Is day care covered?', [confirmed('day_care_covered', { value: true })]).card,
  ];
  for (const card of cards) {
    const cell = limitRow(card).cells[1];
    assert.deepEqual([cell.state, cell.reason], ['not_read', 'no_text']);
  }
});

test('R2-10: a single-policy card keeps one row and no limit row', () => {
  const { card } = realRun(AMBULANCE, [['h-syn-a', { facts: [ambulanceLimit(300000)] }]]);
  assert.equal(card.mode, 'single');
  assert.equal(card.rows.length, 1);
  assert.equal(card.rows[0].id, 'covered_excluded');
});

test('R2-11: a result for another holding is a holding_mismatch', () => {
  assert.deepEqual(forgedPair(forged(result => { result.holdingId = 'h-syn-other'; })), ['not_read', 'holding_mismatch']);
});

test('R2-12: a stop row hands on its own reason', () => {
  assert.deepEqual(forgedPair(forged(result => { result.row = 'P03'; result.reason = 'no_holding'; })), ['not_read', 'no_holding']);
});

test('R2-13: another ask is ask_not_cover', () => {
  assert.deepEqual(forgedPair(forged(result => { result.ask = 'what_limit'; })), ['not_read', 'ask_not_cover']);
});

test('R2-14: an incomplete result is not_complete', () => {
  assert.deepEqual(forgedPair(forged(result => { result.complete = false; })), ['not_read', 'not_complete']);
});

test('R2-15: no limit values is limit_value_missing', () => {
  assert.deepEqual(forgedPair(forged(result => { result.values = []; })), ['not_read', 'limit_value_missing']);
});

test('R2-16: an unconfirmed limit value is limit_unverified', () => {
  assert.deepEqual(forgedPair(forged(result => { result.values[0].confirmed = false; })), ['not_read', 'limit_unverified']);
});

test('R2-17: a limit in days is limit_value_unclear', () => {
  assert.deepEqual(forgedPair(forged(result => { result.values[0].kind = 'days'; })), ['not_read', 'limit_value_unclear']);
});

test('R2-18: a limit of n 0 is limit_value_unclear', () => {
  assert.deepEqual(forgedPair(forged(result => { result.values[0].n = 0; })), ['not_read', 'limit_value_unclear']);
});

test('R2-19: a reviewed source with a cited page is yes on wording', () => {
  const cell = forged(result => {
    result.terms.forEach(term => { term.source = 'reviewed'; });
    result.citations = [{ termKey: 'cover.ambulance', source: 'reviewed', page: 4, quote: 'SYN quote text twelve+ chars', documentSha256: SHA_A }];
  });
  assert.deepEqual([cell.state, cell.reason, cell.basis, cell.citation.page], ['yes', 'limit_confirmed', 'wording', 4]);
});

test('R2-20: a reviewed source with no citation is no_citation', () => {
  assert.deepEqual(forgedPair(forged(result => { result.terms.forEach(term => { term.source = 'reviewed'; }); result.citations = []; })), ['not_read', 'no_citation']);
});

test('R2-21: a mix of confirmed and printed schedule sources is basis_unknown', () => {
  const cell = forged(result => {
    const template = result.terms[0];
    result.terms = [{ ...template, source: 'schedule_confirmed' }, { ...template, source: 'schedule_printed' }];
  });
  assert.deepEqual(forgedPair(cell), ['not_read', 'basis_unknown']);
});

test('R2-22: a depends verdict with a limit_needs reason passes that reason through', () => {
  assert.deepEqual(forgedPair(forged(result => { result.verdict = 'depends'; result.reason = 'limit_needs_si_band'; })), ['not_read', 'limit_needs_si_band']);
});

test('R2-23: a result whose values getter throws is reason_unknown', () => {
  const result = structuredClone(limitBase());
  delete result.values;
  Object.defineProperty(result, 'values', { get() { throw new Error('SYN getter failure'); }, enumerable: true });
  assert.deepEqual(forgedPair(limitCellFromDecide(result, 0, 'h-syn-a')), ['not_read', 'reason_unknown']);
});

test('R2-24: a confirmed percent-of-sum-insured limit is yes', () => {
  const cell = forged(result => { result.values[0].kind = 'percent_of_si'; result.values[0].n = 1000; });
  assert.deepEqual(forgedPair(cell), ['yes', 'limit_confirmed']);
});

test('R2-25: the validator rejects a no limit_payable cell', () => {
  const card = clone(manualCard(['yes', 'yes']));
  Object.assign(card.rows[2].cells[0], { state: 'no', reason: 'limit_confirmed', basis: 'user_confirmed' });
  assert.ok(validatePolicyCompareCard(card).errors.includes('cells'));
});

test('R2-26: the validator rejects a depends limit_payable cell', () => {
  const card = clone(manualCard(['yes', 'yes']));
  Object.assign(card.rows[2].cells[0], { state: 'depends', reason: 'limit_needs_si_band' });
  assert.ok(validatePolicyCompareCard(card).errors.includes('cells'));
});

test('R2-27: the R2-01 card is valid, the other rows are unaffected and rows 4 and 5 stay not built', () => {
  const { card } = limitPair(AMBULANCE, [ambulanceLimit(300000)]);
  assert.equal(validatePolicyCompareCard(card).valid, true);
  assert.deepEqual(card.rows[0].cells.map(cell => cell.state), ['yes', 'not_read']);
  assert.deepEqual(card.rows[1].cells.map(cell => cell.reason), ['no_wait_found', 'no_wait_found']);
  for (const row of card.rows.slice(4)) assert.ok(row.cells.every(cell => cell.state === 'not_read' && cell.reason === 'row_not_built'));
  assert.deepEqual(card.rows.map(row => row.id), COMPARE_CARD_ROW_IDS);
});

// ================= CARD-R3: user_share row (docs/build/evals/CARD-R3.md rows R3-01 to R3-25) =================

const shareRow = card => card.rows[3];
const shareTerms = ({ reviewed, value, status = 'covered' }) => ({
  fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false,
  terms: [{
    termKey: 'share.copay', source: reviewed ? 'reviewed' : 'read', trust: reviewed ? 'reviewed' : 'extracted_unverified', plainAnswer: reviewed,
    status: reviewed ? null : status, value, conditions: [], exceptions: [], scopeNote: null, citation: { pageNumber: 4, quote: 'SYN quote text twelve+ chars', documentSha256: SHA_A },
  }],
});
const COPAY_20 = { bp: 2000 };
const SHARE_INPUTS = {
  H01: () => ({ facts: [ambulanceLimit(300000), confirmed('copay_percent', COPAY_20)] }),
  H02: () => ({ facts: [ambulanceLimit(300000), confirmed('copay_percent', { bp: 0 })] }),
  H03: () => ({ facts: [ambulanceLimit(300000), printed('copay_percent', COPAY_20)] }),
  H04: () => ({ facts: [ambulanceLimit(300000)] }),
  H05: () => ({ facts: [ambulanceLimit(300000), confirmed('deductible', { amountMinor: 2500000 })] }),
  H06: () => ({ facts: [ambulanceLimit(300000), confirmed('copay_zone_percent', { bp: 1000 })] }),
  H07: () => ({ facts: [ambulanceLimit(300000), confirmed('copay_percent', COPAY_20), printed('deductible', { amountMinor: 100 })] }),
  H08: () => ({ facts: [ambulanceLimit(300000)], productTerms: shareTerms({ reviewed: true, value: COPAY_20 }) }),
  H09: () => ({ facts: [ambulanceLimit(300000)], productTerms: shareTerms({ reviewed: false, value: { kind: 'percent_of_claim', n: 2000, unit: 'bp', per: null }, status: 'covered_with_limit' }) }),
  H10: () => ({ facts: [ambulanceLimit(300000), memoryRow('copay_percent', COPAY_20, 'user_declaration', 'conflicting')] }),
  H11: () => ({ facts: [] }),
  H12: () => ({ facts: [ambulanceLimit(300000), confirmed('copay_percent', COPAY_20)], productTerms: shareTerms({ reviewed: true, value: { bp: 1000 } }) }),
};
const sharePair = id => realRun(AMBULANCE, [['h-syn-a', SHARE_INPUTS[id]()], ['h-syn-b']]);
const shareCellOf = id => shareRow(sharePair(id).card).cells[0];
const shareShape = cell => [cell.state, cell.reason];
const shareBase = () => sharePair('H01').results[0];
const forgedShare = change => { const result = structuredClone(shareBase()); change(result); return shareCellFromDecide(result, 0, 'h-syn-a'); };

const SHARE_EXPECTED = {
  H02: ['not_read', 'no_share_found'], H03: ['not_read', 'share_unverified'], H04: ['not_read', 'no_share_found'], H06: ['not_read', 'share_conditional'],
  H07: ['not_read', 'share_unverified'], H09: ['not_read', 'share_unverified'], H10: ['not_read', 'no_share_found'], H11: ['not_read', 'no_text'],
  H12: ['not_read', 'share_unclear'],
};
test('R3-01: a confirmed co-payment fills the cell as yes, user_confirmed, no citation', () => {
  assert.deepEqual(shareCellOf('H01'), { column: 0, state: 'yes', reason: 'share_applies', basis: 'user_confirmed', citation: null, note: null });
  assert.deepEqual(shareRow(sharePair('H01').card).cells[1].reason, 'no_text');
});
for (const [id, expected] of Object.entries(SHARE_EXPECTED)) {
  const row = `R3-${id.slice(1)}`;
  test(`${row}: input ${id} gives ${expected[1]}`, () => {
    assert.deepEqual(shareShape(shareCellOf(id)), expected);
    assert.equal(shareRow(sharePair(id).card).cells[1].reason, 'no_text');
  });
}
test('R3-05: a confirmed deductible fills the cell as yes, user_confirmed', () => {
  const cell = shareCellOf('H05');
  assert.deepEqual([cell.state, cell.reason, cell.basis, cell.citation], ['yes', 'share_applies', 'user_confirmed', null]);
});
test('R3-08: a reviewed co-payment with a page fills the cell as yes on wording with the page', () => {
  const cell = shareCellOf('H08');
  assert.deepEqual([cell.state, cell.reason, cell.basis, cell.citation.page], ['yes', 'share_applies', 'wording', 4]);
});
test('R3-13: a maternity question whose engine answer depends on an unread wait is cover_not_settled', () => {
  const { card } = realRun('Is maternity covered?', [['h-syn-a', { facts: [confirmed('maternity_covered', { value: true }), confirmed('copay_percent', COPAY_20)] }], ['h-syn-b']]);
  assert.deepEqual(shareShape(shareRow(card).cells[0]), ['not_read', 'cover_not_settled']);
});
test('R3-14: a single-policy card keeps one row', () => {
  const { card } = realRun(AMBULANCE, [['h-syn-a', SHARE_INPUTS.H01()]]);
  assert.equal(card.mode, 'single');
  assert.equal(card.rows.length, 1);
});
test('R3-15: a result for another holding is a holding_mismatch', () => {
  assert.deepEqual(shareShape(forgedShare(result => { result.holdingId = 'h-syn-other'; })), ['not_read', 'holding_mismatch']);
});
test('R3-16: a stop row hands on its own reason', () => {
  assert.deepEqual(shareShape(forgedShare(result => { result.row = 'P04'; result.reason = 'record_incomplete'; })), ['not_read', 'record_incomplete']);
});
test('R3-17: an incomplete result is not_complete', () => {
  assert.deepEqual(shareShape(forgedShare(result => { result.complete = false; })), ['not_read', 'not_complete']);
});
test('R3-18: an empty share trace is no_share_found', () => {
  assert.deepEqual(shareShape(forgedShare(result => { result.shares = []; })), ['not_read', 'no_share_found']);
});
test('R3-19: an unclear share entry is share_unclear', () => {
  assert.deepEqual(shareShape(forgedShare(result => { result.shares.find(entry => entry.state === 'share').state = 'unclear'; })), ['not_read', 'share_unclear']);
});
test('R3-20: a printed-only share source is basis_unknown', () => {
  assert.deepEqual(shareShape(forgedShare(result => { result.shares.find(entry => entry.state === 'share').source = 'schedule_printed'; })), ['not_read', 'basis_unknown']);
});
test('R3-21: a reviewed share source with no citation is no_citation', () => {
  assert.deepEqual(shareShape(forgedShare(result => { const entry = result.shares.find(item => item.state === 'share'); entry.source = 'reviewed'; entry.citation = null; })), ['not_read', 'no_citation']);
});
test('R3-22: a result whose shares getter throws is reason_unknown', () => {
  const result = structuredClone(shareBase());
  delete result.shares;
  Object.defineProperty(result, 'shares', { get() { throw new Error('SYN getter failure'); }, enumerable: true });
  assert.deepEqual(shareShape(shareCellFromDecide(result, 0, 'h-syn-a')), ['not_read', 'reason_unknown']);
});
test('R3-23: the validator rejects a no user_share cell', () => {
  const card = clone(manualCard(['yes', 'yes']));
  Object.assign(card.rows[3].cells[0], { state: 'no', reason: 'share_applies', basis: 'user_confirmed' });
  assert.ok(validatePolicyCompareCard(card).errors.includes('cells'));
});
test('R3-24: the validator rejects a depends user_share cell', () => {
  const card = clone(manualCard(['yes', 'yes']));
  Object.assign(card.rows[3].cells[0], { state: 'depends', reason: 'covered_with_share' });
  assert.ok(validatePolicyCompareCard(card).errors.includes('cells'));
});
test('R3-25: cashless_or_pay_first is still not built and the R3-01 card is valid', () => {
  const { card } = sharePair('H01');
  assert.equal(validatePolicyCompareCard(card).valid, true);
  assert.ok(card.rows[4].cells.every(cell => cell.state === 'not_read' && cell.reason === 'row_not_built'));
  const filled = clone(manualCard(['yes', 'yes']));
  Object.assign(filled.rows[4].cells[0], { state: 'yes', reason: 'covered', basis: 'user_confirmed' });
  assert.ok(validatePolicyCompareCard(filled).errors.includes('cells'));
});

// ================= CARD-R5: cited standard-exclusion note (docs/build/evals/CARD-R5.md rows R5-01 to R5-19) =================

const R5_SHA = 'a'.repeat(64);
const R5_QUOTE = 'SYN maternity clause quote';
const R5_FORM = Object.freeze({
  ask: 'is_covered', term_keys: ['excl.18'], item: { category: 'none', text: '' }, member: 'self', holding: 'all', setting: 'unspecified',
  confidence: 'high', signals: { negation: false, full_ask: false, amount_named: false },
});
const r5Clause = (over = {}) => ({ termKey: 'excl.18', code: 'Excl18', documentSha256: R5_SHA, pageNumber: 9, quote: R5_QUOTE, ...over });
const R5_CLAUSES = Object.freeze({
  'R5-01': [r5Clause()],
  'R5-02': [],
  'R5-03': [r5Clause({ termKey: 'excl.05', code: 'Excl05' })],
  'R5-04': [r5Clause({ pageNumber: 0 })],
  'R5-05': [r5Clause({ quote: 'x'.repeat(200) })],
  'R5-06': [r5Clause({ documentSha256: 'xyz' })],
  'R5-07': [r5Clause({ pageNumber: 9 }), r5Clause({ pageNumber: 11, quote: 'SYN second clause quote' })],
  'R5-08': 'x',
});
const r5Terms = standardClauses => ({ fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false, terms: [], standardClauses });
const r5Result = (holdingId, clauses) => decide(R5_FORM, buildPolicyRecord({ holding: { id: holdingId }, memoryFacts: [], members: [SELF_MEMBER], productTerms: r5Terms(clauses) }), TODAY);
const r5Card = (firstId, secondId = 'R5-02') => buildCompareCard({
  form: R5_FORM, results: [r5Result('h-syn-a', R5_CLAUSES[firstId]), r5Result('h-syn-b', R5_CLAUSES[secondId])], holdingIds: ['h-syn-a', 'h-syn-b'],
});
const r5Note = card => card.rows[0].cells[0].note;
const R5_NOTE = { kind: 'standard_exclusion', citation: { page: 9, quote: R5_QUOTE, quoteOmitted: false, documentSha256: R5_SHA } };

test('R5-01: one printed clause gives the cited note and leaves the cell state, reason, basis and citation as without the clause', () => {
  const card = r5Card('R5-01');
  assert.deepEqual(r5Note(card), R5_NOTE);
  const plain = r5Card('R5-02').rows[0].cells[0];
  const { note, ...rest } = card.rows[0].cells[0];
  const { note: plainNote, ...plainRest } = plain;
  assert.deepEqual(rest, plainRest);
  assert.equal(plainNote, null);
  assert.equal(validatePolicyCompareCard(card).valid, true);
});
test('R5-02: no clause gives note null', () => assert.equal(r5Note(r5Card('R5-02')), null));
test('R5-03: a clause for a term that was not asked gives note null', () => assert.equal(r5Note(r5Card('R5-03')), null));
test('R5-04: a clause with page 0 gives note null', () => assert.equal(r5Note(r5Card('R5-04')), null));
test('R5-05: a 200 character quote is dropped whole and flagged omitted', () => {
  assert.deepEqual(r5Note(r5Card('R5-05')), { kind: 'standard_exclusion', citation: { page: 9, quote: null, quoteOmitted: true, documentSha256: R5_SHA } });
});
test('R5-06: a bad document sha is dropped from the citation', () => {
  assert.deepEqual(r5Note(r5Card('R5-06')), { kind: 'standard_exclusion', citation: { page: 9, quote: R5_QUOTE, quoteOmitted: false, documentSha256: null } });
});
test('R5-07: with two clauses for the asked term the first one is the note', () => assert.equal(r5Note(r5Card('R5-07')).citation.page, 9));
test('R5-08: a non-array clause list gives note null', () => assert.equal(r5Note(r5Card('R5-08')), null));
test('R5-09: the second column of a card whose first column has the clause carries note null', () => {
  assert.equal(r5Card('R5-01').rows[0].cells[1].note, null);
});
test('R5-10: single mode carries the note on the single cell', () => {
  const card = buildCompareCard({ form: R5_FORM, results: [r5Result('h-syn-a', R5_CLAUSES['R5-01'])], holdingIds: ['h-syn-a'] });
  assert.equal(card.mode, 'single');
  assert.deepEqual(card.rows[0].cells[0].note, R5_NOTE);
});
test('R5-11: waiting_over, limit_payable and user_share cells keep note null', () => {
  const card = r5Card('R5-01', 'R5-01');
  for (const row of card.rows.slice(1)) for (const cell of row.cells) assert.equal(cell.note, null);
});
test('R5-12: a notes getter that throws gives note null and the same cell otherwise', () => {
  const result = structuredClone(r5Result('h-syn-a', R5_CLAUSES['R5-01']));
  const base = cellFromDecide(result, 0, 'h-syn-a');
  delete result.notes;
  Object.defineProperty(result, 'notes', { get() { throw new Error('SYN getter failure'); }, enumerable: true });
  const forged = cellFromDecide(result, 0, 'h-syn-a');
  assert.equal(forged.note, null);
  assert.deepEqual({ ...forged, note: null }, { ...base, note: null });
});
test('R5-13: a holdingId mismatch gives note null', () => {
  const result = structuredClone(r5Result('h-syn-a', R5_CLAUSES['R5-01']));
  assert.equal(cellFromDecide(result, 0, 'h-syn-other').note, null);
});
test('R5-14: a note on a waiting_over cell is invalid', () => {
  const card = clone(r5Card('R5-01'));
  card.rows[1].cells[0].note = clone(R5_NOTE);
  assert.ok(validatePolicyCompareCard(card).errors.includes('cell_note'));
});
test('R5-15: a note with an extra key is invalid', () => {
  const card = clone(r5Card('R5-01'));
  card.rows[0].cells[0].note.extra = true;
  assert.ok(validatePolicyCompareCard(card).errors.includes('cell_note'));
});
test('R5-16: a note of another kind is invalid', () => {
  const card = clone(r5Card('R5-01'));
  card.rows[0].cells[0].note.kind = 'other';
  assert.ok(validatePolicyCompareCard(card).errors.includes('cell_note'));
});
test('R5-17: a note citation with page 0 is invalid', () => {
  const card = clone(r5Card('R5-01'));
  card.rows[0].cells[0].note.citation.page = 0;
  assert.ok(validatePolicyCompareCard(card).errors.includes('cell_note'));
});
test('R5-18: a valid note on a covered_excluded cell is valid', () => {
  const card = clone(r5Card('R5-01'));
  assert.notEqual(card.rows[0].cells[0].note, null);
  assert.equal(validatePolicyCompareCard(card).valid, true);
});
test('R5-19: the lead with the note equals the lead without it', () => {
  assert.deepEqual(r5Card('R5-01').lead, r5Card('R5-02').lead);
});
