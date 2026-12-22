// Synthetic W3e corpus (TPR W3e): rows S01-S47 for the IRDAI standard exclusion match, two directions (must_match, must_stay_out),
// one row or more per D2 normalisation step and per D4 guard. Built from the IRDAI 2019 standard text plus synthetic insurer lines only.
// FOR LEGAL REVIEW.
import { IRDAI_STANDARD_EXCLUSIONS as X } from '../../src/features/policy-record/product-read/irdai-standard-exclusions.js';
const CODES = ['04', '05', '06', '07', '08', '09', '10', '11', '12', '13', '14', '15', '16', '17', '18'];
const ROMAN = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'xi', 'xii', 'xiii', 'xiv', 'xv', 'xvi', 'xvii', 'xviii'];
const ALPHA = 'abcdefghijklmnop'.split('');
const bare = name => name.replace(/^Exclusion Name: /, '');
const items = code => X[code].body.map(item => item.replace(/^\u2022 /, ''));

// One clause as lines. opts: top (enumerator of the clause), sub (fn index -> enumerator or ''), mark (fn code -> text),
// prefix (keep "Exclusion Name:"), body (override items), name (override name).
function clause(code, opts = {}) {
  const { top = 'i.', sub = n => `${ALPHA[n]}.`, mark = c => `Code \u2013 Excl${c}`, prefix = false, body = items(code), name } = opts;
  const entry = X[code];
  const printed = name ?? (prefix ? entry.name : bare(entry.name));
  if (printed === '') return [`${top} ${body.join(' ')} ${mark(code)}`];
  const lines = [`${top} ${printed}: ${mark(code)}`];
  body.forEach((item, n) => {
    const enumerated = X[code].body[n]?.startsWith('\u2022 ') ?? true;
    const e = enumerated ? sub(n) : '';
    lines.push(e ? `${e} ${item}` : item);
  });
  return lines;
}

const HEADING = '2. Standard General Exclusions';
const TAIL = ['3. Specific Exclusions', 'a. SYN specific item one: injury in a declared war zone.', 'b. Any dental treatment unless arising from an accident.'];
const BENEFITS = ['1. Benefits', 'a. In-patient hospitalisation expenses are covered up to the sum insured.'];
function doc({ codes = CODES, heading = HEADING, before = BENEFITS, after = TAIL, edit = {}, extra = {}, top = n => `${ROMAN[n]}.` } = {}) {
  const lines = [...before, heading];
  codes.forEach((code, n) => {
    const built = edit[code] ? edit[code](clause(code, { top: top(n), ...(extra[code] ?? {}) })) : clause(code, { top: top(n), ...(extra[code] ?? {}) });
    lines.push(...built);
  });
  lines.push(...after);
  return [lines.join('\n')];
}
const page = (text, n) => ({ page_number: n + 1, page_sha256: String(n + 1).repeat(64), text });
const all = (match, marked, reason) => Object.fromEntries(CODES.map(code => [code, { match, marked, ...(reason ? { reason } : {}) }]));
const only = (base, over) => ({ ...base, ...over });
const ok = { match: true, marked: true };
const miss = { match: false, marked: false, reason: 'no_exact_match' };
const refused = reason => ({ match: true, marked: false, reason });
const rows = [];
const add = (id, direction, rule, pages, expect, extra = {}) => rows.push({ id, direction, rule, pages: pages.map(page), expect, ...extra });
const swap = (code, from, to) => lines => lines.map(line => line.replace(from, to));

// ---- must-match baselines ----
add('S01', 'must_match', 'base: all 15 standard clauses, name-first and body-first layouts', doc(), all(true, true));
add('S19', 'must_match', 'name form: "Exclusion Name:" prefix kept', doc({ extra: { '05': { prefix: true } } }), all(true, true));
add('S20a', 'must_match', 'mark form "(Code-Excl04)"', doc({ extra: { '04': { mark: c => `(Code-Excl${c})` } } }), all(true, true));
add('S20b', 'must_match', 'mark form "Code - Excl 04"', doc({ extra: { '04': { mark: c => `Code - Excl ${c}` } } }), all(true, true));
add('S20c', 'must_match', 'mark form "(Excl04)"', doc({ extra: { '04': { mark: c => `(Excl${c})` } } }), all(true, true));
add('S25', 'must_match', 'G1: the clause printed twice, both exact', doc({ codes: [...CODES, '07'] }), all(true, true));

// ---- D2 normalisation, each step both ways ----
add('S02', 'must_match', 'N1 soft hyphen inside a word joins', doc({ edit: { '16': swap('16', 'unproven treatment,', 'unproven treat\u00adment,') } }), all(true, true));
add('S03', 'must_stay_out', 'N1 must-not: a plain hyphen inside a word on one line', doc({ edit: { '16': swap('16', 'unproven treatment,', 'unproven treat-ment,') } }), only(all(true, true), { 16: miss }));
add('S04', 'must_match', 'N2 line-break hyphen keeps the hyphen ("co-\\nmorbidities")', doc({ edit: { '06': swap('06', 'severe co-morbidities', 'severe co-\nmorbidities') } }), all(true, true));
add('S05', 'must_stay_out', 'N2 must-not: a split word ("treat-\\nment") stays split', doc({ edit: { '16': swap('16', 'unproven treatment,', 'unproven treat-\nment,') } }), only(all(true, true), { 16: miss }));
add('S06', 'must_match', 'N3 enumerator styles: (a), 1), bullet, (iii), multi-level C.2.4.', doc({
  top: n => [`C.2.${n + 1}.`, `(${ROMAN[n]})`, `${n + 1})`][n % 3],
  extra: { '04': { sub: n => `(${ALPHA[n]})` }, '05': { sub: n => `${n + 1})` }, '17': { sub: () => '\u2022' }, '18': { sub: n => `(${ROMAN[n]})` } },
}), all(true, true));
add('S07', 'must_stay_out', 'N3 must-not: an enumerator inserted inside a sub-item', doc({ edit: { '08': swap('08', 'unless for reconstruction', 'unless\nb) for reconstruction') } }), only(all(true, true), { '08': miss }));
add('S08', 'must_match', 'N4 white space: double spaces, tab, no-break space, line wraps', doc({ edit: { '11': swap('11', 'any hospital or by any', 'any  hospital\tor\u00a0by\nany') } }), all(true, true));
add('S09', 'must_stay_out', 'N4 must-not: two words run together', doc({ edit: { '04': swap('04', 'any admission', 'anyadmission') } }), only(all(true, true), { '04': miss }));
const ped = slot2 => [[
  'Waiting periods', `1. Pre-Existing Diseases - Code- Excl01`,
  `a) ${items('01')[0].replace('{D}', '48 months')}`, `b) ${items('01')[1]}`, `c) ${items('01')[2]}`, `d) ${items('01')[3].replace('{D}', slot2)}`,
].join('\n')];
add('S10', 'must_match', 'N5 slot: one duration token, the same in both slots (Excl01, report only)', ped('48 months'), { '01': { match: true, marked: false, reason: 'no_exclusion_heading' } }, { codes: ['01'] });
add('S11', 'must_stay_out', 'N5 must-not: the two slots differ (48 vs 36 months)', ped('36 months'), { '01': { match: true, marked: false, reason: 'slots_differ' } }, { codes: ['01'] });
add('S12', 'must_stay_out', 'N5 must-not: a spelled-out duration', [ped('48 months')[0].replace('48 months', 'forty-eight months')], { '01': miss }, { codes: ['01'] });
add('S13', 'must_stay_out', 'strict case: a changed capital refuses the match (no case folding in D2)', doc({ edit: { '04': swap('04', 'Expenses related to any admission', 'expenses related to any admission') } }), only(all(true, true), { '04': miss }));
add('S13b', 'must_match', 'case-fold variant (reported option only): the same row matches with caseFold', doc({ edit: { '04': swap('04', 'Expenses related to any admission', 'expenses related to any admission') } }), all(true, true), { caseFold: true });
add('S14', 'must_stay_out', 'partial clause: Excl04 sub-item b missing', doc({ edit: { '04': lines => lines.slice(0, 2) } }), only(all(true, true), { '04': miss }));
add('S15', 'must_stay_out', 'one word changed: "except ectopic" -> "including ectopic"', doc({ edit: { 18: swap('18', 'except ectopic', 'including ectopic') } }), only(all(true, true), { 18: miss }));
add('S16', 'must_stay_out', 'sub-items reordered', doc({ edit: { '04': lines => [lines[0], lines[2], lines[1]] } }), only(all(true, true), { '04': miss }));
add('S17', 'must_stay_out', 'extra words inside the body', doc({ edit: { 15: swap('15', 'less than 7.5 dioptres', 'less than 7.5 dioptres or more') } }), only(all(true, true), { 15: miss }));
add('S18', 'must_stay_out', 'name changed', doc({ extra: { '04': { name: 'Investigations & Evaluation' } } }), only(all(true, true), { '04': miss }));
add('S21', 'must_stay_out', 'Excl02 printed exactly never matches (open insurer list)', [[HEADING, `i. Specified disease/procedure waiting period: Code - Excl02`, ...items('02').map((t, n) => `${ALPHA[n]}) ${t.replace('{D}', '24 months')}`), 'Cataract, Hernia'].join('\n')], { '02': { match: false, marked: false, reason: 'open_list' } }, { codes: ['02'] });
add('S46', 'must_stay_out', 'modified clause: "are excluded, except for sex reassignment surgery"', doc({ edit: { '07': swap('07', 'of the opposite sex.', 'of the opposite sex are excluded, except for sex reassignment surgery.') } }), only(all(true, true), { '07': miss }));
add('S45', 'must_stay_out', 'near copy: "as a professional" -> "as an amateur"', doc({ edit: { '09': swap('09', 'as a professional', 'as an amateur') } }), only(all(true, true), { '09': miss }));

// ---- page breaks ----
const HEAD = 'SYN Health Insurer Ltd Policy Wording';
const FOOT = n => `Page ${n} of 3`;
{
  const lines = doc()[0].split('\n');
  const cut1 = lines.findIndex(line => line.includes('Excl10'));
  const cut2 = lines.findIndex(line => line.includes('Excl15'));
  const p = [lines.slice(0, cut1), lines.slice(cut1, cut2), lines.slice(cut2)].map((part, n) => [HEAD, ...part, FOOT(n + 1)].join('\n'));
  add('S23', 'must_match', 'running header and footer between two clauses at a page break', p, all(true, true));
  const at = lines.findIndex(line => line.includes('Excl18'));
  const q = [lines.slice(0, cut1), lines.slice(cut1, at + 2), lines.slice(at + 2)].map((part, n) => [HEAD, ...part, FOOT(n + 1)].join('\n'));
  add('S22', 'must_stay_out', 'page break inside a clause (header lines in the middle) refuses the match', q, only(all(true, true), { 18: miss }));
}

// ---- D4 guards ----
const withBefore = extraLines => [...BENEFITS, ...extraLines];
add('S24', 'must_stay_out', 'G1: a note elsewhere names the code', doc({ before: withBefore(['b. SYN Plan Teal members: Excl07 is lifted for them.']) }), only(all(true, true), { '07': refused('code_elsewhere') }));
add('S26', 'must_stay_out', 'G1: printed twice, second copy changed', doc({ codes: [...CODES, '07'], edit: {}, after: [...TAIL] }).map(t => {
  const parts = t.split('\n'); const last = parts.lastIndexOf(parts.find(l => l.includes('to those of the opposite sex.')));
  parts[last] = parts[last].replace('opposite sex.', 'opposite sex, unless medically necessary.'); return parts.join('\n');
}), only(all(true, true), { '07': refused('code_elsewhere') }));
add('S27', 'must_stay_out', 'G2: a sentence appended on the same line', doc({ edit: { 10: swap('10', 'with criminal intent.', 'with criminal intent. Claims after an accident are paid in full.') } }), only(all(true, true), { 10: refused('clause_continues') }));
add('S28', 'must_stay_out', 'G2: a plain line appended after the clause', doc({ edit: { 10: lines => [...lines, 'Claims after an accident are paid in full.'] } }), only(all(true, true), { 10: refused('clause_continues') }));
add('S27b', 'must_stay_out', 'G2 + G7: "This exclusion does not apply" appended refuses every code', doc({ edit: { 10: lines => [...lines, 'This exclusion does not apply to accidents.'] } }), only(all(true, false, 'exclusions_modified_doc'), { 10: refused('clause_continues') }));
add('S47', 'must_stay_out', 'G2: an example list appended after the clause', doc({ edit: { 10: lines => [...lines, '(for example SYN listed acts one and two).'] } }), only(all(true, true), { 10: refused('clause_continues') }));
add('S29', 'must_stay_out', 'G2: an extra sub-item after the standard sub-items', doc({ edit: { 18: lines => [...lines, 'c. Expenses for ectopic pregnancy are payable.'] } }), only(all(true, true), { 18: refused('extra_sub_item') }));
add('S30', 'must_stay_out', 'G2: an uncoded sibling item with a modifier right after the clause', doc({ edit: { 16: lines => [...lines, 'xiv. Notwithstanding the above, assisted reproduction is paid under Plan Gold.'] } }), only(all(true, true), { 16: refused('sibling_modifier'), 17: refused('name_signal_elsewhere') }));
add('S31', 'must_stay_out', 'G3: the exclusion named next to "covered" elsewhere', doc({ before: withBefore(['b. Maternity expenses are covered under Plan Gold.']) }), only(all(true, true), { 18: refused('name_signal_elsewhere') }));
add('S32', 'must_stay_out', 'G3: buy-back', doc({ before: withBefore(['b. A buy back option is available for obesity treatment.']) }), only(all(true, true), { '06': refused('name_signal_elsewhere') }));
add('S33', 'must_stay_out', 'G3: negation', doc({ before: withBefore(['b. We do not exclude cosmetic surgery after burns.']) }), only(all(true, true), { '08': refused('name_signal_elsewhere') }));
add('S43', 'must_stay_out', 'G3: add-on', doc({ before: withBefore(['b. Maternity cover is available as an add-on.']) }), only(all(true, true), { 18: refused('name_signal_elsewhere') }));
add('S44', 'must_stay_out', 'G3: plan variant', doc({ before: withBefore(['b. Under the Platinum plan variant, refractive error correction is payable.']) }), only(all(true, true), { 15: refused('name_signal_elsewhere') }));
add('S34', 'must_stay_out', 'G7: exclusions waived in general', doc({ before: withBefore(['b. The standard exclusions listed below are waived for Plan Platinum.']) }), all(true, false, 'exclusions_modified_doc'));
add('S35', 'must_stay_out', 'G7 code-only sentence: only the named code is refused', doc({ before: withBefore(['b. SYN Plan Teal: exclusion code (Code-Excl 06) is deleted for its members.']) }), only(all(true, true), { '06': refused('code_elsewhere') }));
add('S36', 'must_match', 'G7 reference to one non-standard item id printed once: other codes stay marked', doc({
  before: withBefore(['b. For the SYN teal benefit, Exclusion C.3.7 is waived.']), after: ['3. Specific Exclusions', 'C.3.7. Any dental treatment unless arising from an accident.'],
}), all(true, true));
add('S37', 'must_stay_out', 'G7 reference to a standard clause item id: every code refused', doc({
  top: n => `C.2.${n + 1}.`, before: withBefore(['b. For the SYN teal benefit, Exclusion C.2.1 is waived.']),
}), all(true, false, 'exclusions_modified_doc'));
add('S38', 'must_stay_out', 'P: no exclusions heading before the list', doc({ heading: '2. What we pay for' }), all(true, false, 'no_exclusion_heading'));
add('S39', 'must_stay_out', 'P: the heading carries a modifier', doc({ heading: '2. Exclusions waived under the Optional Cover' }), all(true, false, 'heading_modifier'));
add('S40', 'must_stay_out', 'P: a lead-in line with a modifier between heading and list', doc({ heading: `${HEADING}\nWe will cover the following treatments:` }), all(true, false, 'lead_in_modifier'));
add('S41', 'must_stay_out', 'start: a plain-line clause after an ordinary sentence', [[...BENEFITS, HEADING, 'i. Investigation & Evaluation: Code \u2013 Excl04', `a. ${items('04')[0]}`, `b. ${items('04')[1]}`, 'We will pay for the following.', `${items('12')[0]} Code \u2013 Excl12`, ...TAIL].join('\n')],
  { '04': refused('clause_continues'), 12: refused('clause_start_unclear') }, { codes: ['04', '12'] });
const reader = (status, extra = {}) => [{ term_key: 'excl.18', status, conditions: [], reader: 'model_a', ...extra }];
add('S42a', 'must_stay_out', 'G4: a reader says covered', doc(), only(all(true, true), { 18: refused('reader_conflict') }), { modelRows: reader('covered') });
add('S42b', 'must_stay_out', 'G4: a reader says unclear', doc(), only(all(true, true), { 18: refused('reader_conflict') }), { modelRows: reader('unclear') });
add('S42c', 'must_stay_out', 'G4: a reader adds a condition', doc(), only(all(true, true), { 18: refused('reader_conflict') }), { modelRows: reader('not_covered', { conditions: ['plan_variant'] }) });
add('S42d', 'must_match', 'G4: a reader agrees (not_covered, nothing else)', doc(), all(true, true), { modelRows: reader('not_covered') });

export const SYNTHETIC_ROWS = Object.freeze(rows);
