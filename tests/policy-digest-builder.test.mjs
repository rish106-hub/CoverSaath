// ADR 0040 S5: the pure digest builder. Page routing and packing, the per-line validator, the conflict rule and the markdown render.
// No database, no model, no network. Synthetic text only.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DIGEST_GROUPS, DIGEST_GROUP_TERMS, DIGEST_SECTIONS, LIMITS, dropPage, groupForFactKey, lineIdFor, planCalls, renderDigest, routePages, routeText,
  validateLines, withLineIds, applyConflictRule,
} from '../src/features/policy-digest/index.js';
import { INSURER_UNCHECKED_LABEL } from '../src/features/insurance-rules/fact-source-label.js';

const WAITING = 'Waiting period. Pre-existing diseases are covered after 36 months of continuous coverage. The initial waiting period is 30 days. Specific disease waiting is 24 months.';
const ROOM = 'Room rent is limited to 1% of the sum insured per day. ICU charges are limited to 2% of the sum insured per day. Proportionate deduction applies to other charges.';
const page = (documentId, pageNumber, text) => ({ documentId, pageNumber, text, pageSha256: 'a'.repeat(64) });
const bytes = text => Buffer.byteLength(text, 'utf8');

test('lexicon: nine groups with at least 12 lowercase stems each', () => {
  assert.deepEqual(Object.keys(DIGEST_GROUP_TERMS), DIGEST_GROUPS);
  for (const group of DIGEST_GROUPS) {
    const terms = DIGEST_GROUP_TERMS[group];
    assert.ok(terms.length >= 12, group);
    assert.equal(new Set(terms).size, terms.length, group);
    for (const term of terms) assert.equal(term, term.toLowerCase());
  }
  assert.equal(DIGEST_SECTIONS.length, 15);
});

test('routing is deterministic, scores distinct stems and sends a page to at most 3 groups', () => {
  assert.deepEqual(routeText(WAITING), routeText(WAITING));
  assert.equal(routeText(WAITING)[0], 'G3');
  assert.deepEqual(routeText(ROOM).slice(0, 1), ['G2']);
  const everything = DIGEST_GROUPS.flatMap(group => DIGEST_GROUP_TERMS[group].slice(0, 4)).join('. ');
  assert.ok(routeText(everything).length <= 3 && routeText(everything).length >= 1);
  assert.deepEqual(routeText('one stray exclusion only'), []);
  const input = [page('d1', 3, WAITING), page('d1', 2, ROOM), page('d1', 1, 'Welcome to our company. Thank you for the trust.')];
  const first = routePages(input);
  assert.deepEqual(first, routePages([...input].reverse()));
  assert.equal(first.stats.unrouted_pages, 1);
  assert.ok(first.byGroup.G3.some(entry => entry.pageNumber === 3));
  for (const entry of input) assert.ok(DIGEST_GROUPS.filter(group => first.byGroup[group].includes(entry)).length <= 3);
});

test('a page of definitions routes to G9 when it says means or defined twice', () => {
  const text = 'Widget means a small device. Gadget means a larger device.';
  assert.equal(scoreOf(text), 0);
  assert.equal(routePages([page('d1', 2, 'Widget means a small device.')]).stats.unrouted_pages, 1);
  assert.deepEqual(routePages([page('d1', 1, text)]).byGroup.G9.map(entry => entry.pageNumber), [1]);
});
const scoreOf = text => routeText(text).length;

test('schedule, identity and contact pages are dropped before any model call', () => {
  const schedule = 'Policy Schedule. Name of the insured: Asha Test. Date of birth 01/01/1990. Premium paid Rs 12,000. Mobile 9876543210. Address: 1 Test Street.';
  const contact = `${WAITING} For help write to care@insurer.example.test or call 1800 000 0000.`;
  assert.equal(dropPage(schedule), true);
  assert.equal(dropPage(contact), true);
  assert.equal(dropPage(WAITING), false);
  const routed = routePages([page('d1', 1, schedule), page('d1', 2, contact), page('d1', 3, WAITING)]);
  assert.equal(routed.stats.dropped_pages, 2);
  assert.equal(routed.stats.routed_pages, 1);
});

test('own fact keys map to groups and only four personal value keys exist', () => {
  assert.equal(groupForFactKey('room_rent_limit'), 'G2');
  assert.equal(groupForFactKey('room_rent_text'), 'G2');
  assert.equal(groupForFactKey('waiting_ped'), 'G3');
  assert.equal(groupForFactKey('sum_insured'), 'G1');
  assert.equal(groupForFactKey('plan_option'), 'G1');
  assert.equal(groupForFactKey('premium_total'), null);
  assert.equal(groupForFactKey('member_age'), null);
});

test('packing: at most 24,000 insurer bytes per call, split by page order, own text in the first call, never more than 24 calls', () => {
  const big = 'Waiting period for pre-existing disease is 36 months. '.repeat(190); // about 10 KB
  assert.ok(bytes(big) > 9_000 && bytes(big) < 12_000);
  const pages = [1, 2, 3, 4, 5].map(n => page('d1', n, big));
  const { byGroup } = routePages(pages);
  assert.equal(byGroup.G3.length, 5);
  const own = { G3: { windows: [{ ref: 'op:c1', page: 3, text: 'Waiting period is 36 months for pre-existing disease.' }], facts: [{ ref: 'of:f1', label: 'Waiting period for ped', value: '36 months', page: 3 }] } };
  const { calls } = planCalls({ routed: { G3: byGroup.G3 }, own });
  const g3 = calls.filter(call => call.group === 'G3');
  assert.equal(g3.length, 3);
  for (const call of g3) assert.ok(call.pages.filter(entry => entry.source === 'insurer_wording').reduce((sum, entry) => sum + bytes(entry.text), 0) <= LIMITS.INSURER_BYTES);
  assert.deepEqual(g3.flatMap(call => call.pages.filter(entry => entry.source === 'insurer_wording').map(entry => entry.page)), [1, 2, 3, 4, 5]);
  assert.equal(g3[0].pages.filter(entry => entry.source === 'own_pdf').length, 1);
  assert.equal(g3[0].own_facts.length, 1);
  assert.equal(g3[1].own_facts.length, 0);
  assert.deepEqual(g3[0].sections.map(entry => entry.key), ['waiting']);
  assert.ok(g3.every((call, index) => call.index === index));
  // Over 24 calls: tails are dropped and counted.
  const many = Array.from({ length: 80 }, (_, n) => page('d1', n + 1, big));
  const heavy = planCalls({ routed: Object.fromEntries(DIGEST_GROUPS.map(group => [group, many])) });
  assert.equal(heavy.calls.length, LIMITS.MAX_CALLS);
  assert.ok(heavy.stats.overflow_calls > 0);
});

test('packing: own text over 6,000 bytes spills into extra own-only calls', () => {
  const windows = Array.from({ length: 4 }, (_, n) => ({ ref: `op:c${n}`, page: n + 1, text: 'x'.repeat(2_500) }));
  const { calls, stats } = planCalls({ routed: {}, own: { G2: { windows } } });
  assert.equal(calls.length, 2);
  assert.equal(stats.own_only_calls, 2);
  for (const call of calls) assert.ok(call.pages.reduce((sum, entry) => sum + bytes(entry.text), 0) <= LIMITS.OWN_BYTES);
});

// ---- validator ----
const SOURCE_TEXT = 'Waiting period. Pre-existing diseases are covered after 36 months of continuous coverage.\nThe initial waiting period is 30 days. Specific disease waiting is 24 months.';
const ctx = () => ({
  sections: [{ key: 'waiting', topics: ['initial_waiting', 'ped_waiting', 'specific_waiting', 'maternity_waiting', 'waiting_reduction'] }, { key: 'exclusions', topics: ['permanent_exclusion', 'specific_exclusion'] }],
  sources: new Map([
    ['ip:d1:2', { source: 'insurer_wording', text: SOURCE_TEXT, page: 2, documentId: 'd1', versionId: 'v1' }],
    ['op:c1', { source: 'own_pdf', text: 'The initial waiting period is 60 days.', page: 3, documentId: 'own1', versionId: null }],
  ]),
});
const good = (extra = {}) => ({ section: 'waiting', sub: 'initial', topic: 'initial_waiting', ref: 'ip:d1:2', quote: 'The initial waiting period is 30 days.', statement: 'The initial waiting period is 30 days.', status: 'extracted_unverified', ...extra });
const run = lines => validateLines(lines, ctx());

test('validator keeps a good line (whitespace in the quote is squashed) and adds source, page and status', () => {
  const { kept, dropped } = run([good({ quote: 'The  initial waiting\nperiod is 30 days.' })]);
  assert.deepEqual(dropped, {});
  assert.equal(kept.length, 1);
  assert.equal(kept[0].quote, 'The initial waiting period is 30 days.');
  assert.deepEqual([kept[0].source, kept[0].page, kept[0].documentId, kept[0].versionId, kept[0].status], ['insurer_wording', 2, 'd1', 'v1', 'extracted_unverified']);
});

test('validator drops each bad line with its reason', () => {
  const cases = [
    ['quote_not_verbatim', good({ quote: 'The initial waiting period is 45 days.', statement: 'The initial waiting period is 45 days.' })],
    ['number_not_in_quote', good({ statement: 'The initial waiting period is 45 days.' })],
    ['number_not_in_quote', good({ statement: 'Waiting is 1 year.' })],
    ['advice', good({ statement: 'You should buy a plan with a shorter wait than 30 days.' })],
    ['outcome_promise', good({ statement: 'Your claim will be paid after 30 days.' })],
    ['identifier', good({ statement: 'Wait 30 days, ID ABCDE1234F.' })],
    ['identity_label', good({ statement: 'Name of the insured waits 30 days.' })],
    ['contact', good({ statement: 'Write to care@insurer.example.test about 30 days.' })],
    ['bad_ref', good({ ref: 'ip:d9:9' })],
    ['bad_topic', good({ topic: 'copay' })],
    ['bad_topic', good({ topic: 'definition' })],
    ['bad_section', good({ section: 'copay' })],
    ['bad_sub', good({ sub: 'permanent' })],
    ['bad_sub', good({ section: 'exclusions', topic: 'permanent_exclusion', sub: 'initial' })],
    ['quote_length', good({ quote: '   ' })],
    ['quote_length', good({ quote: `${SOURCE_TEXT} ${SOURCE_TEXT}` })],
    ['statement_format', good({ statement: 'The wait is [30 days].' })],
    ['statement_format', good({ statement: 'The "initial" wait is 30 days.' })],
    ['statement_format', good({ statement: 'The initial wait\nis 30 days.' })],
    ['statement_format', good({ statement: `${'The initial wait is 30 days. '.repeat(10)}` })],
    ['own_claim_on_insurer', good({ statement: 'Your policy has an initial wait of 30 days.' })],
  ];
  for (const [reason, line] of cases) {
    const { kept, dropped } = run([line]);
    assert.equal(kept.length, 0, `${reason}: ${JSON.stringify(line.statement)}`);
    assert.deepEqual(dropped, { [reason]: 1 }, JSON.stringify(line.statement));
  }
});

test('validator: an own-source line may speak of "your policy"; a cross-call ref and a duplicate are dropped; counts add up', () => {
  const own = good({ ref: 'op:c1', quote: 'The initial waiting period is 60 days.', statement: 'Your policy has an initial wait of 60 days.' });
  const result = run([own, good(), good(), good({ ref: 'ip:other-call:7' }), good({ topic: 'nope' })]);
  assert.deepEqual(result.kept.map(line => line.source), ['own_pdf', 'insurer_wording']);
  assert.deepEqual(result.dropped, { duplicate: 1, bad_ref: 1, bad_topic: 1 });
  // A repeat across calls is a duplicate when the caller shares `seen`.
  const seen = new Set();
  validateLines([good()], ctx(), { seen });
  assert.deepEqual(validateLines([good()], ctx(), { seen }).dropped, { duplicate: 1 });
});

// ---- ids, conflicts and render ----
const kept = (line, extra = {}) => ({ ...run([line]).kept[0], ...extra });
const digestLines = lines => withLineIds('h1', lines);

test('line id: dl_ plus 16 hex, stable across runs, changes when the quote, page or holding changes', () => {
  const base = { holdingId: 'h1', section: 'waiting', source: 'insurer_wording', sourceRef: 'ip:d1:2', page: 2, quote: 'The initial waiting period is 30 days.' };
  const id = lineIdFor(base);
  assert.match(id, /^dl_[0-9a-f]{16}$/);
  assert.equal(lineIdFor({ ...base, quote: 'The  initial waiting\nperiod is 30 days.' }), id);
  assert.equal(digestLines([kept(good())])[0].lineId, id);
  assert.equal(digestLines([kept(good())])[0].lineId, digestLines([kept(good())])[0].lineId);
  assert.notEqual(lineIdFor({ ...base, quote: 'The initial waiting period is 60 days.' }), id);
  assert.notEqual(lineIdFor({ ...base, page: 3 }), id);
  assert.notEqual(lineIdFor({ ...base, holdingId: 'h2' }), id);
});

test('conflict rule A4: household topic keeps both lines, own first, insurer tagged, section 16 entry', () => {
  const ownRoom = kept(good({ section: 'waiting', topic: 'initial_waiting', ref: 'op:c1', quote: 'The initial waiting period is 60 days.', statement: 'Initial wait is 60 days.' }));
  assert.equal(ownRoom.source, 'own_pdf');
  // initial_waiting is product-wide: two printed values, no side preferred.
  const product = applyConflictRule(digestLines([kept(good()), ownRoom]));
  assert.equal(product.lines.length, 2);
  assert.ok(product.lines.every(line => !line.conflictNote));
  assert.deepEqual(product.conflicts.map(item => item.text), ['Conflict: Initial waiting. Two printed values; check the pages cited.']);

  const householdCtx = {
    sections: [{ key: 'plan', topics: ['sum_insured'] }],
    sources: new Map([['op:s', { source: 'own_pdf', text: 'Sum insured Rs 5,00,000 floater.', page: 1, documentId: 'o', versionId: null }], ['ip:d1:1', { source: 'insurer_wording', text: 'Sum insured options are Rs 10,00,000 and above.', page: 1, documentId: 'd1', versionId: 'v1' }]]),
  };
  const lines = validateLines([
    { section: 'plan', sub: null, topic: 'sum_insured', ref: 'ip:d1:1', quote: 'Sum insured options are Rs 10,00,000 and above.', statement: 'Sum insured options start at Rs 10,00,000.', status: 'extracted_unverified' },
    { section: 'plan', sub: null, topic: 'sum_insured', ref: 'op:s', quote: 'Sum insured Rs 5,00,000 floater.', statement: 'Sum insured is Rs 5,00,000.', status: 'extracted_unverified' },
  ], householdCtx).kept;
  const result = applyConflictRule(digestLines(lines));
  assert.equal(result.lines.length, 2);
  assert.deepEqual(result.lines.filter(line => line.conflictNote).map(line => line.source), ['insurer_wording']);
  assert.deepEqual(result.conflicts, [{ topic: 'sum_insured', section: 'plan', text: "Conflict: Sum insured. Your document and the insurer's wording differ; see Plan and sum insured." }]);
  // Same numbers on both sides: no conflict.
  const same = validateLines([
    { section: 'plan', sub: null, topic: 'sum_insured', ref: 'op:s', quote: 'Sum insured Rs 5,00,000 floater.', statement: 'Sum insured is Rs 5,00,000.', status: 'extracted_unverified' },
  ], householdCtx).kept;
  assert.deepEqual(applyConflictRule(digestLines(same)).conflicts, []);
});

const GOLDEN = [
  "# Policy digest",
  "",
  "Summary built by a model from your policy document and the insurer's wording. Each line carries the source, page and quote it rests on. Not checked. (Draft wording, FOR LEGAL REVIEW.)",
  "",
  "## Plan and sum insured",
  "- Not built. [unknown]",
  "",
  "## Room rent and ICU",
  "- Not built. [unknown]",
  "",
  "## Waiting periods",
  "### Initial",
  "- Initial wait is 60 days. (From your policy document, not checked) Quote: \"The initial waiting period is 60 days.\" [own_pdf, p.3] ^dl_0ad7fe0421ee5426",
  "- The initial waiting period is 30 days. (From the insurer's wording, not checked) Quote: \"The initial waiting period is 30 days.\" [insurer_wording, p.2] ^dl_46175064e39de066",
  "### Pre-existing diseases",
  "- Pre-existing diseases wait 36 months. (From the insurer's wording, not checked) Quote: \"Pre-existing diseases are covered after 36 months of continuous coverage.\" [insurer_wording, p.2] ^dl_a1a61d579eb992a2",
  "",
  "## Exclusions",
  "- Not stated in either source. [unknown]",
  "",
  "## Co-payment and deductible",
  "- Not built. [unknown]",
  "",
  "## Sub-limits",
  "- Not built. [unknown]",
  "",
  "## Day care treatment",
  "- Not built. [unknown]",
  "",
  "## Pre- and post-hospitalisation",
  "- Not built. [unknown]",
  "",
  "## AYUSH, domiciliary, organ donor and ambulance",
  "- Not built. [unknown]",
  "",
  "## Bonus and restore benefits",
  "- Not built. [unknown]",
  "",
  "## Claims process and timelines",
  "- Not built. [unknown]",
  "",
  "## Renewal, portability and migration",
  "- Not built. [unknown]",
  "",
  "## Cancellation and free look",
  "- Not built. [unknown]",
  "",
  "## Definitions",
  "- Not built. [unknown]",
  "",
  "## Optional covers and variants",
  "- Not built. [unknown]",
  "",
  "## Open questions and conflicts",
  "- Conflict: Initial waiting. Two printed values; check the pages cited.",
  "- Specific waiting [unknown]",
  "- Maternity waiting [unknown]",
  "- Waiting reduction [unknown]",
  "- Permanent exclusion [unknown]",
  "- Specific exclusion [unknown]",
  '',
].join('\n');

test('render golden: header, sections in order, sub-headings, own first then insurer by page, empty and not-built lines, section 16', () => {
  const lines = digestLines(validateLines([
    good({ sub: 'ped', topic: 'ped_waiting', quote: 'Pre-existing diseases are covered after 36 months of continuous coverage.', statement: 'Pre-existing diseases wait 36 months.' }),
    good(),
    good({ ref: 'op:c1', quote: 'The initial waiting period is 60 days.', statement: 'Initial wait is 60 days.' }),
  ], ctx()).kept);
  const { markdown, lineIndex } = renderDigest({ lines, sectionsBuilt: ['waiting', 'exclusions'] });
  assert.equal(markdown, GOLDEN);
  assert.deepEqual(lineIndex.map(entry => [entry.id, entry.source]), [['dl_0ad7fe0421ee5426', 'own_pdf'], ['dl_46175064e39de066', 'insurer_wording'], ['dl_a1a61d579eb992a2', 'insurer_wording']]);
  assert.deepEqual(lineIndex[0], {
    id: 'dl_0ad7fe0421ee5426', section: 'waiting', sub: 'initial', topic: 'initial_waiting', source: 'own_pdf', sourceRef: 'op:c1', documentId: 'own1', versionId: null, page: 3,
    quote: 'The initial waiting period is 60 days.', statement: 'Initial wait is 60 days.', status: 'extracted_unverified',
  });
  assert.equal(lineIndex[1].versionId, 'v1');
  const headings = [...markdown.matchAll(/^## (.+)$/gm)].map(match => match[1]);
  assert.deepEqual(headings, [...DIGEST_SECTIONS.map(entry => entry.heading), 'Open questions and conflicts']);
});

test('render: section 16 lists conflicts, open memory conflicts and every topic of a built section with no kept line; unbuilt sections are not listed', () => {
  const lines = digestLines(validateLines([good(), good({ ref: 'op:c1', quote: 'The initial waiting period is 60 days.', statement: 'Initial wait is 60 days.' })], ctx()).kept);
  const { markdown } = renderDigest({ lines, sectionsBuilt: ['waiting', 'exclusions'], openConflicts: ['Conflict: Sum insured. Two stored values differ.'] });
  const open = markdown.split('## Open questions and conflicts\n')[1].trim().split('\n');
  assert.deepEqual(open, [
    '- Conflict: Initial waiting. Two printed values; check the pages cited.',
    '- Conflict: Sum insured. Two stored values differ.',
    '- Ped waiting [unknown]', '- Specific waiting [unknown]', '- Maternity waiting [unknown]', '- Waiting reduction [unknown]',
    '- Permanent exclusion [unknown]', '- Specific exclusion [unknown]',
  ]);
  assert.match(markdown, /## Plan and sum insured\n- Not built\. \[unknown\]/);
  assert.match(markdown, /## Exclusions\n- Not stated in either source\. \[unknown\]/);
  // Everything known and built: nothing open.
  assert.match(renderDigest({ lines: [], sectionsBuilt: [] }).markdown, /## Open questions and conflicts\n- Nothing open\. \[none\]\n$/);
});

test('render is deterministic and the same evidence gives the same ids on a rebuild', () => {
  const build = () => renderDigest({ lines: digestLines(validateLines([good(), good({ ref: 'op:c1', quote: 'The initial waiting period is 60 days.', statement: 'Initial wait is 60 days.' })], ctx()).kept), sectionsBuilt: ['waiting'] });
  assert.deepEqual(build(), build());
  const changed = renderDigest({ lines: digestLines(validateLines([good({ quote: 'Pre-existing diseases are covered after 36 months of continuous coverage.', statement: 'Covered after 36 months.', topic: 'ped_waiting', sub: 'ped' })], ctx()).kept), sectionsBuilt: ['waiting'] });
  assert.notEqual(build().lineIndex[1]?.id, changed.lineIndex[0].id);
});
