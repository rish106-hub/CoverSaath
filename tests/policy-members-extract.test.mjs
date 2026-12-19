// Tests for the layout-robust insured-member extractor (T1.1). Expected members come from the synthetic fixture file
// (scripts/fixtures/synthetic-family-schedules.mjs); layouts the fixture file does not hold (medical-history table, inline PED
// line, insured-since column, premium table, adversarial blocks) are built here from the same invented names.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { LAYOUTS } from '../scripts/fixtures/synthetic-family-schedules.mjs';
import { MEMBER_RELATIONSHIPS } from '../src/contracts/member-relationships.js';
import { extractInsuredMembers, mapPrintedRelation, parseListedConditions, readAnnexureConditions } from '../src/features/policy-members/index.js';

const row = cells => `<tr>${cells.map(cell => `<td>${cell}</td>`).join('')}</tr>`;
const table = rows => ({ tag: 'table', text: `<table>${rows.map(row).join('')}</table>` });
const paragraph = text => ({ tag: 'paragraph', text });
const layout = id => LAYOUTS.find(item => item.id === id);
const namesOf = result => result.members.map(member => member.printedName).sort();

test('A3 every fixture layout yields exactly its members with the right relation', () => {
  assert.deepEqual(LAYOUTS.map(item => item.id), ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8', 'L9', 'L10', 'L11']);
  for (const fixture of LAYOUTS) {
    const result = extractInsuredMembers(fixture.pages);
    assert.deepEqual(namesOf(result), fixture.members.map(member => member.name).sort(), `${fixture.id} member set`);
    for (const expected of fixture.members) {
      const got = result.members.find(member => member.printedName === expected.name);
      assert.equal(got.relation, expected.relation, `${fixture.id} relation of ${expected.name}`);
      assert.ok(MEMBER_RELATIONSHIPS.includes(got.relation), `${fixture.id} relation is an enum value`);
      assert.equal(got.page, expected.page, `${fixture.id} page of ${expected.name}`);
    }
  }
});

test('A3 L11 returns no member for a nominee, an agent or a TPA contact', () => {
  assert.equal(extractInsuredMembers(layout('L11').pages).members.length, 0);
});

test('A3 L7 keeps the proposer out of the members', () => {
  const result = extractInsuredMembers(layout('L7').pages);
  assert.deepEqual(result.members.map(member => member.relation).sort(), ['father', 'mother']);
  assert.ok(result.proposer === null || result.proposer.printedName === 'Farhan Qureshi');
  assert.ok(!namesOf(result).includes('Farhan Qureshi'));
});

test('A3 L10 reads page 2 only', () => {
  const result = extractInsuredMembers(layout('L10').pages);
  assert.deepEqual(result.members.map(member => [member.relation, member.page]).sort(), [['self', 2], ['spouse', 2]]);
});

test('relation map covers Hinglish, in-laws, proposer words and punctuation variants', () => {
  const cases = [
    ['Wife', 'spouse'], ['Husband', 'spouse'], ['Patni', 'spouse'], ['Pati', 'spouse'], ['Beta', 'son'], ['Beti', 'daughter'],
    ['Father-in-law', 'in_law'], ['Mother-in-law', 'in_law'], ['Proposer', 'self'], ['Policyholder', 'self'],
    ['Child', 'other'], ['Parent', 'other'], ['WIFE', 'spouse'], ['Father In Law', 'in_law'], ['father-in-law.', 'in_law'],
    ['Self (Proposer)', 'self'], ['Brother', 'sibling'], ['Cousin', 'other'], ['', 'other'],
  ];
  for (const [printed, relation] of cases) assert.equal(mapPrintedRelation(printed), relation, printed);
});

test('PED L1 Mother lists diabetes, the others list nothing, and the split table keeps page 2 rows', () => {
  const result = extractInsuredMembers(layout('L1').pages);
  assert.equal(result.members.length, 4);
  const mother = result.members.find(member => member.relation === 'mother');
  assert.deepEqual(mother.listedConditions, ['diabetes']);
  assert.deepEqual(mother.listedConditionsRaw, ['Diabetes Mellitus']);
  assert.equal(mother.page, 2);
  for (const member of result.members.filter(item => item !== mother)) {
    assert.deepEqual(member.listedConditions, []);
    assert.equal(member.page, 1);
  }
});

test('PED split table with an insured-since column and a repeated premium table adds no member', () => {
  const pages = [
    { page: 1, blocks: [table([
      ['Insured Name', 'Relationship', 'Insured Since'],
      ['Ravi Verma', 'Self', '01/04/2019'], ['Asha Verma', 'Spouse', '2019-04-01'],
    ])] },
    { page: 2, blocks: [
      table([['Kabir Verma', 'Son', '15-Aug-2021']]),
      table([['Insured Name', 'Premium'], ['Ravi Verma', '9,000'], ['Asha Verma', '8,000'], ['Kabir Verma', '3,000']]),
      table([['Ravi Verma', 'Self', '01/04/2019']]),
    ] },
  ];
  const result = extractInsuredMembers(pages);
  assert.deepEqual(namesOf(result), ['Asha Verma', 'Kabir Verma', 'Ravi Verma']);
  assert.deepEqual(result.members.map(member => member.insuredSince), ['2019-04-01', '2019-04-01', '2021-08-15']);
  assert.ok(result.members.every(member => /^\d{4}-\d{2}-\d{2}$/.test(member.insuredSince)));
  assert.equal(result.members.find(member => member.printedName === 'Kabir Verma').page, 2);
});

test('PED medical-history table is matched by member number, not row order', () => {
  const members = table([
    ['Member No', 'Insured Member(s)', 'Relationship'],
    ['1', 'Gurpreet Sandhu', 'Self'], ['2', 'Harjit Sandhu', 'Spouse'], ['3', 'Kabir Verma', 'Son'],
  ]);
  const history = [['Member No', 'Medical History'], ['2', 'Hypertension'], ['3', 'Asthma']];
  for (const rows of [history, [history[0], history[2], history[1]]]) {
    const result = extractInsuredMembers([{ page: 1, blocks: [members, table(rows)] }]);
    const byName = Object.fromEntries(result.members.map(member => [member.printedName, member.listedConditions]));
    assert.deepEqual(byName, { 'Gurpreet Sandhu': [], 'Harjit Sandhu': ['hypertension'], 'Kabir Verma': ['asthma'] });
  }
});

test('PED inline on a numbered line lands on that member, None, Nil and a dash mean no condition', () => {
  const result = extractInsuredMembers([{ page: 1, blocks: [
    paragraph('Insured members'),
    paragraph('1. Joydeep Das - Self - 45 Yrs - Hypertension\n2. Paromita Das - Spouse - 44 Yrs - None\n3. Ananya Das - Mother - 71 Yrs'),
  ] }]);
  assert.deepEqual(result.members.map(member => [member.printedName, member.listedConditions]),
    [['Joydeep Das', ['hypertension']], ['Paromita Das', []], ['Ananya Das', []]]);
  for (const text of ['None', 'Nil', '-', 'nil', 'N/A']) assert.deepEqual(parseListedConditions(text), { ids: [], raw: [] }, text);
  assert.deepEqual(parseListedConditions('Hypertension, Type 2 diabetes'), { ids: ['hypertension', 'diabetes'], raw: ['Hypertension', 'Type 2 diabetes'] });
});

test('PED text that matches no known condition becomes other and keeps the printed words', () => {
  assert.deepEqual(parseListedConditions('Migraine'), { ids: ['other'], raw: ['Migraine'] });
  const result = extractInsuredMembers([{ page: 1, blocks: [table([
    ['Insured Name', 'Relationship', 'Pre-Existing Disease'], ['Tara Rao', 'Self', 'Migraine'],
  ])] }]);
  assert.deepEqual([result.members[0].listedConditions, result.members[0].listedConditionsRaw], [['other'], ['Migraine']]);
});

test('A3 key-value lines group by repeated name keys', () => {
  const result = extractInsuredMembers([{ page: 1, blocks: [
    paragraph('Insured Member: Nazia Qureshi\nRelationship with Proposer: Self\nPED Declared: None'),
    paragraph('Insured Member: Imran Qureshi\nRelationship with Proposer: Son\nPED Declared: Asthma'),
  ] }]);
  assert.deepEqual(result.members.map(member => [member.printedName, member.relation, member.listedConditions]),
    [['Nazia Qureshi', 'self', []], ['Imran Qureshi', 'son', ['asthma']]]);
});

test('A3 vertical card per member starts a new member at each name label', () => {
  const result = extractInsuredMembers([{ page: 1, blocks: [table([
    ['Name', 'Sneha Rao'], ['Relation', 'Proposer'], ['Pre-existing illness', 'None'],
    ['Name', 'Tara Rao'], ['Relation', 'Daughter'], ['Pre-existing illness', 'Asthma'],
  ])] }]);
  assert.deepEqual(result.members.map(member => [member.printedName, member.relation, member.listedConditions]),
    [['Sneha Rao', 'self', []], ['Tara Rao', 'daughter', ['asthma']]]);
});

test('adversarial nominee, proposer, agent, TPA, header and empty rows never become members', () => {
  const l1 = layout('L1');
  const injected = [
    paragraph('Nominee Details'),
    table([['Nominee Name', 'Relationship with Proposer', 'Share'], ['Biju Thomas', 'Father-in-law', '100%']]),
    paragraph('Proposer Details'),
    table([['Name', 'Ravi Verma'], ['Address', 'Synthetic Lane']]),
    paragraph('Proposer Name: Imran Qureshi'),
    paragraph('Agent Name: Harjit Sandhu'),
    paragraph('Third Party Administrator (TPA)'),
    table([['Name', 'Relationship'], ['Gurpreet Sandhu', 'Contact']]),
    table([['Insured Name', 'Relationship', 'Age'], ['', '', ''], ['', 'Spouse', ''], ['Total', '', '']]),
  ];
  // Header repeat and empty rows inside the member table itself, too.
  const withJunkRows = l1.pages[0].blocks.map(block => (block.tag === 'table'
    ? { ...block, text: block.text.replace('</table>', `${row(['Sr No', 'Insured Name', 'Relationship', 'Age', 'Pre-existing Condition'])}${row(['', '', '', '', ''])}${row(['9', '', 'Spouse', '', ''])}</table>`) }
    : block));
  const pages = [{ page: 1, blocks: [...injected, ...withJunkRows] }, l1.pages[1]];
  const result = extractInsuredMembers(pages);
  assert.deepEqual(namesOf(result), l1.members.map(member => member.name).sort());
  for (const name of ['Biju Thomas', 'Gurpreet Sandhu', 'Harjit Sandhu', 'Imran Qureshi']) assert.ok(!namesOf(result).includes(name), name);
});

test('F2 adversarial party headings printed with a colon guard the next table (colon, space and case variants)', () => {
  const partyTable = table([['Name', 'Relationship', 'Share'], ['Biju Thomas', 'Mother', '100%']]);
  const memberTable = table([['Insured Name', 'Relationship'], ['Tara Rao', 'Self']]);
  const headings = [
    'Nominee Details:', 'NOMINEE DETAILS :', 'nominee details：', 'Nominee:', 'Agent Details:', 'AGENT DETAILS :',
    'TPA Details:', 'Tpa Details :', 'Proposer Details:', 'Appointee Details:',
  ];
  for (const heading of headings) {
    // The party table is skipped and the real insured table that follows it is still read.
    const result = extractInsuredMembers([{ page: 1, blocks: [paragraph(heading), partyTable, paragraph('Insured members'), memberTable] }]);
    assert.deepEqual(namesOf(result), ['Tara Rao'], heading);
    // Same heading with a label-first table (Name / Relationship down column 1) must not become a member either.
    const labelFirst = table([['Name', 'Biju Thomas'], ['Relationship', 'Mother']]);
    assert.deepEqual(namesOf(extractInsuredMembers([{ page: 1, blocks: [paragraph(heading), labelFirst] }])), [], `${heading} label-first`);
  }
  // Key-value lines after the heading are guarded too.
  assert.deepEqual(namesOf(extractInsuredMembers([{ page: 1, blocks: [paragraph('Nominee Details:\nName: Biju Thomas\nRelationship: Mother')] }])), []);
  // A colon heading for the insured members is not a party heading and still reads.
  assert.deepEqual(namesOf(extractInsuredMembers([{ page: 1, blocks: [paragraph('Insured Members:'), memberTable] }])), ['Tara Rao']);
});

test('adversarial nominee table printed with plain headers under a nominee heading is skipped', () => {
  const pages = [{ page: 1, blocks: [
    paragraph('Nominee details'),
    table([['Name', 'Relationship', 'Share'], ['Biju Thomas', 'Mother', '100%']]),
    paragraph('Insured members'),
    table([['Name', 'Relationship'], ['Tara Rao', 'Self']]),
  ] }];
  assert.deepEqual(namesOf(extractInsuredMembers(pages)), ['Tara Rao']);
});

test('adversarial nominee table right after a member table, same width, no heading, adds nobody', () => {
  const memberTable = table([['Insured Name', 'Relationship', 'Age'], ['Arjun Iyer', 'Self', '45']]);
  const nominee = table([['Nominee Name', 'Relationship with Proposer', 'Share'], ['Biju Thomas', 'Father-in-law', '100%']]);
  assert.deepEqual(namesOf(extractInsuredMembers([{ page: 1, blocks: [memberTable, nominee] }])), ['Arjun Iyer']);
  assert.deepEqual(namesOf(extractInsuredMembers([{ page: 1, blocks: [memberTable] }, { page: 2, blocks: [nominee] }])), ['Arjun Iyer']);
  const wide = layout('L1');
  const nomineeWide = table([['Nominee Name', 'Relationship with Proposer', 'Share', 'Age', 'Address'], ['Biju Thomas', 'Father-in-law', '100%', '70', 'Synthetic Lane']]);
  const result = extractInsuredMembers([wide.pages[0], { page: 2, blocks: [nomineeWide] }]);
  assert.ok(!namesOf(result).includes('Biju Thomas'));
  assert.equal(result.members.length, 3);
});

test('determinism: three runs give identical output and the input is not mutated', () => {
  for (const fixture of LAYOUTS) {
    const before = structuredClone(fixture.pages);
    const runs = [1, 2, 3].map(() => JSON.stringify(extractInsuredMembers(fixture.pages)));
    assert.equal(runs[0], runs[1]);
    assert.equal(runs[1], runs[2]);
    assert.deepEqual(fixture.pages, before, `${fixture.id} input untouched`);
  }
});

test('extractor tolerates empty and malformed input without a member', () => {
  for (const input of [undefined, null, [], [{ page: 1 }], [{ page: 1, blocks: [null, { tag: 'table', text: '' }, { tag: 'paragraph' }] }]]) {
    assert.deepEqual(extractInsuredMembers(input).members, []);
  }
});

// ---- T1.R2 fix round (G1, G2) ----

const plainMemberTable = () => table([['Name', 'Relationship', 'Age'], ['Arjun Iyer', 'Self', '41'], ['Meera Iyer', 'Spouse', '38']]);

test('G1 a blank key that ends in a name, code or number is a field, not a section heading', () => {
  for (const blankKey of ['Agent Code:', 'Nominee Name:', 'Proposer Name:', 'TPA:', 'Agent No:', 'Nominee ID:', 'TPA Number:']) {
    const result = extractInsuredMembers([{ page: 1, blocks: [paragraph(`${blankKey}\nPolicy No: SYN-1`), plainMemberTable()] }]);
    assert.deepEqual(namesOf(result), ['Arjun Iyer', 'Meera Iyer'], blankKey);
  }
  const proposerFirst = extractInsuredMembers([{ page: 1, blocks: [paragraph('Proposer Name:\nPolicy No: SYN-1'), plainMemberTable()] }]);
  assert.ok(namesOf(proposerFirst).includes('Arjun Iyer'), 'the first insured is still a member');
});

test('G1 a bare party word or a party word with Details, Information or Particulars still guards the next member table', () => {
  for (const heading of ['Nominee Details:', 'NOMINEE DETAILS :', 'Agent Details:', 'TPA Information:', 'Proposer Particulars:', 'Nominee:', 'Appointee Details:']) {
    // A table with no member evidence under the heading stays out; a table with a Self row is a member table (T1.R4 step 4).
    assert.deepEqual(namesOf(extractInsuredMembers([{ page: 1, blocks: [paragraph(heading), nomineeRowTable()] }])), [], heading);
    assert.deepEqual(namesOf(extractInsuredMembers([{ page: 1, blocks: [paragraph(heading), plainMemberTable()] }])), ['Arjun Iyer', 'Meera Iyer'], heading);
  }
});

test('G2 a nominee key-value block followed by a member header table does not hide the members', () => {
  const nomineeBlock = paragraph('Nominee Details:\nName: Biju Thomas\nRelationship: Son');
  const result = extractInsuredMembers([{ page: 1, blocks: [nomineeBlock, plainMemberTable()] }]);
  assert.deepEqual(namesOf(result), ['Arjun Iyer', 'Meera Iyer']);
  assert.ok(!namesOf(result).includes('Biju Thomas'));
  // A table that names its own party still stays out, even after key-value lines.
  const titled = table([['Nominee Details'], ['Name', 'Relationship'], ['Biju Thomas', 'Son']]);
  assert.deepEqual(namesOf(extractInsuredMembers([{ page: 1, blocks: [nomineeBlock, titled] }])), []);
});

// ---- T1.R3 fix round (H1-H3) ----

const nomineeRowTable = () => table([['Name', 'Relationship', 'Age'], ['Synthetic Nominee', 'Son', '12']]);
const memberCountOf = blocks => extractInsuredMembers([{ page: 1, blocks }]).members.length;

test('H1 a party heading keeps its guard across unrelated field lines, adjacent or across blocks', () => {
  const cases = [
    ['NOMINEE DETAILS', 'Nominee Share: 100%'],
    ['NOMINEE DETAILS', 'Appointee: NA'],
    ['NOMINEE DETAILS', 'Policy No: SYN-1'],
    ['Proposer Details', 'Mobile: 9000000000'],
  ];
  for (const [heading, field] of cases) {
    assert.equal(memberCountOf([paragraph(`${heading}\n${field}`), nomineeRowTable()]), 0, `${heading} + ${field} adjacent`);
    assert.equal(memberCountOf([paragraph(heading), paragraph(field), nomineeRowTable()]), 0, `${heading} + ${field} across blocks`);
  }
});

test('H2 a blank key that names a party is a heading unless it ends in a field word', () => {
  const headings = [
    'Nominee Detail:', 'Nominee Info:', 'Details of Nominee:', 'Details of the Nominee:', 'Particulars of Nominee:',
    'Intermediary Details:', 'Broker Details:', 'Advisor Details:', 'Agent / Broker Details:', 'Nominee & Appointee Details:',
    'Third Party Administrator:', 'Policyholder Details:',
  ];
  for (const heading of headings) assert.equal(memberCountOf([paragraph(heading), nomineeRowTable()]), 0, heading);
  // G1 kept: a bare blank "TPA:" label followed by a field line and a member table still reads the members.
  assert.equal(memberCountOf([paragraph('TPA:\nPolicy No: SYN-1'), plainMemberTable()]), 2, 'blank TPA label');
  for (const blankKey of ['Agent Code:', 'Nominee Name:', 'TPA No:']) {
    assert.equal(memberCountOf([paragraph(`${blankKey}\nPolicy No: SYN-1`), plainMemberTable()]), 2, blankKey);
  }
});

test('H3 plural and possessive party words fold to the singular heading', () => {
  for (const base of ['Nominee(s) Details', "Nominee's Details", 'Nominees Details']) {
    for (const heading of [base, `${base}:`]) assert.equal(memberCountOf([paragraph(heading), nomineeRowTable()]), 0, heading);
  }
});

test('H1 a party record printed as name and relationship lines still lets the next member table read (G2 kept)', () => {
  const nomineeBlock = paragraph('Nominee Details:\nNominee Name: Synthetic Nominee\nRelationship: Son');
  assert.equal(memberCountOf([nomineeBlock, plainMemberTable()]), 2);
});

// ---- T1.R4 party-guard corpus ----

const partyGuardCorpus = JSON.parse(readFileSync(new URL('./fixtures/policy-members/party-guard-corpus.json', import.meta.url), 'utf8'));

test('T1.R4 party-guard corpus: every row yields its exact member set, known residuals yield their pinned output', () => {
  assert.equal(partyGuardCorpus.rows.length, 217);
  assert.equal(partyGuardCorpus.knownResiduals.length, 8);
  const residuals = new Map(partyGuardCorpus.knownResiduals.map(item => [item.id, item]));
  const failures = [];
  for (const corpusRow of partyGuardCorpus.rows) {
    const got = namesOf(extractInsuredMembers(corpusRow.pages));
    const want = residuals.has(corpusRow.id) ? [...residuals.get(corpusRow.id).got].sort() : [...corpusRow.wantNames].sort();
    if (JSON.stringify(got) !== JSON.stringify(want)) failures.push(`${corpusRow.id} (${corpusRow.direction}) want ${JSON.stringify(want)} got ${JSON.stringify(got)}`);
  }
  assert.deepEqual(failures, []);
});

// ---- RM2.3 (#453) age band ----

const NOW = new Date('2026-12-01T00:00:00Z');
const bandsOf = result => Object.fromEntries(result.members.map(member => [member.printedName, member.ageBand]));
const onePage = blocks => [{ page: 1, blocks }];

test('E1 corpus with a clock: same members, bands only on wanted members, exactly 58 bands, none on a known residual', () => {
  const residualIds = new Set(partyGuardCorpus.knownResiduals.map(item => item.id));
  const failures = [];
  let banded = 0;
  for (const corpusRow of partyGuardCorpus.rows) {
    const withClock = extractInsuredMembers(corpusRow.pages, { now: NOW });
    if (JSON.stringify(namesOf(withClock)) !== JSON.stringify(namesOf(extractInsuredMembers(corpusRow.pages)))) failures.push(`${corpusRow.id} names changed`);
    for (const member of withClock.members.filter(item => item.ageBand !== null)) {
      banded += 1;
      if (!corpusRow.wantNames.includes(member.printedName)) failures.push(`${corpusRow.id} band on ${member.printedName}`);
      if (residualIds.has(corpusRow.id)) failures.push(`${corpusRow.id} residual has a band`);
    }
  }
  assert.deepEqual(failures, []);
  assert.equal(banded, 58);
});

test('E2 layouts: exactly 21 bands; L1 gives Ravi 31-45, Asha 31-45, Kabir 6-12, Sunita 61+', () => {
  const total = LAYOUTS.reduce((sum, fixture) => sum + extractInsuredMembers(fixture.pages, { now: NOW }).members.filter(member => member.ageBand !== null).length, 0);
  assert.equal(total, 21);
  const l1 = bandsOf(extractInsuredMembers(layout('L1').pages, { now: NOW }));
  assert.equal(l1['Ravi Verma'], '31-45');
  assert.equal(l1['Asha Verma'], '31-45');
  assert.equal(l1['Kabir Verma'], '6-12');
  assert.equal(l1['Sunita Verma'], '61+');
});

test('E3 a nominee age column in the member table gives no band', () => {
  const result = extractInsuredMembers(onePage([table([['Name', 'Relationship', 'Age', 'Nominee', 'Nominee Age'], ['Ravi Verma', 'Self', '41', 'Asha Verma', '70']])]), { now: NOW });
  const ravi = result.members.find(member => member.printedName === 'Ravi Verma');
  assert.ok(ravi);
  assert.equal(ravi.ageBand, null);
});

test('E4 a table under a nominee, agent or TPA heading gives no band even when it is read', () => {
  const cases = [
    onePage([paragraph('Nominee Details'), table([['Name', 'Relationship', 'Date of Birth'], ['Sunita Verma', 'Mother', '12/03/1958']])]),
    onePage([paragraph('Agent Details'), table([['Name', 'Relationship', 'DOB'], ['Kabir Verma', 'Son', '02/05/2016']])]),
    onePage([paragraph('TPA Details:\nTPA Name: Synthetic Administrator'), table([['Name', 'Relationship', 'Age'], ['Kabir Verma', 'Son', '12']])]),
  ];
  for (const pages of cases) {
    for (const member of extractInsuredMembers(pages, { now: NOW }).members) assert.equal(member.ageBand, null, member.printedName);
  }
});

test('E5 a date of birth gives a band against now, is never returned, and wins over a printed age', () => {
  const pages = onePage([table([['Insured Name', 'Relationship', 'Date of Birth'], ['Ravi Verma', 'Self', '14/03/1984'], ['Kabir Verma', 'Son', '02/05/2016']])]);
  const result = extractInsuredMembers(pages, { now: NOW });
  assert.deepEqual(bandsOf(result), { 'Ravi Verma': '31-45', 'Kabir Verma': '6-12' });
  assert.deepEqual(bandsOf(extractInsuredMembers(pages)), { 'Ravi Verma': null, 'Kabir Verma': null });
  const text = JSON.stringify(result);
  for (const date of ['14/03/1984', '1984-03-14', '02/05/2016', '2016-05-02']) assert.ok(!text.includes(date), date);
  const both = extractInsuredMembers(onePage([table([['Insured Name', 'Relationship', 'Age', 'DOB'], ['Ravi Verma', 'Self', '30', '14/03/1984']])]), { now: NOW });
  assert.equal(bandsOf(both)['Ravi Verma'], '31-45');
});

test('E6 unreadable values give null, keep the member and leave warnings unchanged', () => {
  const withColumn = (label, value) => onePage([table([['Insured Name', 'Relationship', label], ['Ravi Verma', 'Self', value]])]);
  const without = extractInsuredMembers(onePage([table([['Insured Name', 'Relationship'], ['Ravi Verma', 'Self']])]), { now: NOW });
  for (const [label, value] of [['Date of Birth', '31/02/1984'], ['Date of Birth', '01/01/2030'], ['Date of Birth', 'unknown'], ['Age', '8 months'], ['Age', '150']]) {
    const result = extractInsuredMembers(withColumn(label, value), { now: NOW });
    assert.deepEqual(namesOf(result), ['Ravi Verma'], `${label} ${value}`);
    assert.equal(result.members[0].ageBand, null, `${label} ${value}`);
    assert.deepEqual(result.warnings, without.warnings, `${label} ${value}`);
  }
  assert.equal(extractInsuredMembers(withColumn('Age', '38 Yrs'), { now: NOW }).members[0].ageBand, '31-45');
});

test('E7 key-value and label-first records: first Age wins, a party key closes capture, a party label row or two Age rows give null', () => {
  const kv = text => bandsOf(extractInsuredMembers(onePage([paragraph(text)]), { now: NOW }));
  assert.equal(kv('Name: Ravi Verma\nRelationship: Self\nAge: 41\nNominee Name: Asha Verma\nNominee Age: 70\nAge: 70')['Ravi Verma'], '31-45');
  const kabir = 'Name: Kabir Verma\nRelationship: Son';
  for (const tail of ['Proposer Name: Ravi Verma\nAge: 41', 'Agent Name: Synthetic Agent\nAge: 52', 'TPA Name: Synthetic Administrator\nDate of Birth: 01/01/1970', 'Policyholder: Ravi Verma\nAge: 41']) {
    assert.equal(kv(`${kabir}\n${tail}`)['Kabir Verma'], null, tail);
  }
  assert.equal(kv('Name: Kabir Verma\nRelationship: Son\nAge: 8\nAge: 41')['Kabir Verma'], '6-12');
  assert.equal(kv('Name: Sunita Verma\nRelationship: Mother\nDate of Birth: 12/03/1958')['Sunita Verma'], '61+');
  const labelFirst = extra => bandsOf(extractInsuredMembers(onePage([table([['Name', 'Ravi Verma', 'Asha Verma'], ['Relationship', 'Self', 'Spouse'], ['Age', '41', '38'], ...extra])]), { now: NOW }));
  assert.deepEqual(labelFirst([]), { 'Ravi Verma': '31-45', 'Asha Verma': '31-45' });
  for (const band of Object.values(labelFirst([['Nominee', 'Asha Verma']]))) assert.equal(band, null);
  for (const band of Object.values(labelFirst([['Age', '41', '38']]))) assert.equal(band, null);
});

test('E8 numbered lines carry no band', () => {
  const result = extractInsuredMembers(onePage([paragraph('1. Ravi Verma - Self - 41 yrs - M')]), { now: NOW });
  const ravi = result.members.find(member => member.printedName === 'Ravi Verma');
  assert.ok(ravi);
  assert.equal(ravi.ageBand, null);
});

// ---- I504 declared conditions from the special-conditions table, text lines and the annexure (synthetic names and conditions) ----
const PED_HEADER = ['Plan/Add On name', 'Name of Insured Person', 'Exclusion/Exclusion Wavier **', 'Loading Reason', 'Special Condition / Declared Pre-existing Disease'];
const WRAPPED_HEADER = [['Plan/Add On', 'Name of Insured', 'Exclusion/Exclusion', 'Loading', 'Special Condition / Declared Pre-'], ['name', 'Person', 'Wavier **', 'Reason', 'existing Disease']];
const familyTable = table([['Name', 'Relation'], ['ANITA RAO', 'Self'], ['VIKRAM RAO', 'Spouse'], ['MIRA RAO', 'Daughter']]);
const pagesOf = (...blocks) => [{ page: 1, blocks: [familyTable, ...blocks] }];
const rawOf = (result, name) => result.members.find(member => member.printedName === name).listedConditionsRaw;
const loadingRow = (name, text, plan = 'Plan A') => [plan, name, '', `Pre Existing Disease Loading:${text}`, ''];

test('I504 E1 E2 E4 a one-row header reads the loading cell or the declared-PED cell and skips a plan stub row', () => {
  const result = extractInsuredMembers(pagesOf(table([PED_HEADER, loadingRow('ANITA RAO', 'Glimmerosis'), ['s', '', '', '', '']])));
  assert.deepEqual(rawOf(result, 'ANITA RAO'), ['Glimmerosis']);
  assert.deepEqual(result.members.find(member => member.printedName === 'ANITA RAO').listedConditions, ['other']);
  assert.equal(result.members.length, 3);
  assert.deepEqual(result.warnings, []);
  const declared = extractInsuredMembers(pagesOf(table([PED_HEADER, ['Plan A', 'ANITA RAO', '', '', 'Glimmerosis']])));
  assert.deepEqual(rawOf(declared, 'ANITA RAO'), ['Glimmerosis']);
});

test('I504 E3 a header wrapped over two rows is merged', () => {
  const result = extractInsuredMembers(pagesOf(table([...WRAPPED_HEADER, loadingRow('VIKRAM RAO', 'Fernitis')])));
  assert.deepEqual(rawOf(result, 'VIKRAM RAO'), ['Fernitis']);
});

test('I504 E3 must-not-merge: a data row is never swallowed into the header', () => {
  // (a) the data row carries a colon, so it is not a header continuation.
  const withColon = extractInsuredMembers(pagesOf(table([WRAPPED_HEADER[0], loadingRow('ANITA RAO', 'Glimmerosis')])));
  assert.deepEqual(rawOf(withColon, 'ANITA RAO'), []);
  // (b) short, no colon, but the joined name cell is not a name label.
  const short = extractInsuredMembers(pagesOf(table([WRAPPED_HEADER[0], ['Plan A', 'ANITA RAO', '', '', '']])));
  assert.deepEqual(rawOf(short, 'ANITA RAO'), []);
  assert.equal(short.members.length, 3);
});

test('I504 E5 a member printed on two rows keeps both items', () => {
  const result = extractInsuredMembers(pagesOf(table([PED_HEADER, loadingRow('ANITA RAO', 'Glimmerosis'), loadingRow('ANITA RAO', 'Zarvox Syndrome')])));
  assert.deepEqual(rawOf(result, 'ANITA RAO'), ['Glimmerosis', 'Zarvox Syndrome']);
});

test('I504 E6 E7 text lines attach by the printed name', () => {
  const result = extractInsuredMembers(pagesOf(paragraph('Plan A ANITA RAO Pre Existing Disease Loading:Glimmerosis\nPlan A VIKRAM RAO Pre Existing Disease Loading:Diabetes Mellitus')));
  assert.deepEqual(rawOf(result, 'ANITA RAO'), ['Glimmerosis']);
  assert.deepEqual(result.members.find(member => member.printedName === 'VIKRAM RAO').listedConditions, ['diabetes']);
});

test('I504 E8 E9 text lines naming nobody, or only a shared surname, attach nothing', () => {
  for (const line of ['Plan A KABIR SEN Pre Existing Disease Loading:Fernitis', 'Plan A RAO Pre Existing Disease Loading:Fernitis']) {
    const result = extractInsuredMembers(pagesOf(paragraph(line)));
    assert.equal(result.members.length, 3, line);
    for (const member of result.members) assert.deepEqual(member.listedConditionsRaw, [], line);
  }
});

test('I504 E10 E11 E12 E13 exclusions, premium loadings, generic and empty cells add nothing', () => {
  const cases = [
    ['Plan A', 'MIRA RAO', 'Exclusion:Tolbin', '', ''],
    ['Plan A', 'MIRA RAO', '', 'Premium Loading:10%', ''],
    ['Plan A', 'MIRA RAO', '', '', 'Pre Existing Disease'],
    ['Plan A', 'MIRA RAO', '', '', 'NIL'],
    ['Plan A', 'MIRA RAO', '', '', '-'],
    ['Plan A', 'MIRA RAO', '', '', 'None'],
  ];
  for (const cells of cases) assert.deepEqual(rawOf(extractInsuredMembers(pagesOf(table([PED_HEADER, cells]))), 'MIRA RAO'), [], cells.join('|'));
});

// #749: the real schedule shape puts "Pre Existing Disease" in the Exclusion cell and "Loading:X" in the Loading Reason cell.
const splitRow = (name, loading, exclusion = 'Pre Existing Disease') => ['Plan A', name, exclusion, loading, ''];

test('I749 S1 a split loading line (PED in Exclusion, Loading:X in Loading Reason) reads X, one-row and wrapped header', () => {
  const one = extractInsuredMembers(pagesOf(table([PED_HEADER, splitRow('ANITA RAO', 'Loading:Glimmerosis'), splitRow('VIKRAM RAO', 'Loading:Diabetes')])));
  assert.deepEqual(rawOf(one, 'ANITA RAO'), ['Glimmerosis']);
  assert.deepEqual(one.members.find(member => member.printedName === 'VIKRAM RAO').listedConditions, ['diabetes']);
  assert.deepEqual(rawOf(one, 'MIRA RAO'), []);
  assert.deepEqual(one.warnings, []);
  const wrapped = extractInsuredMembers(pagesOf(table([...WRAPPED_HEADER, splitRow('VIKRAM RAO', 'Loading : Fernitis')])));
  assert.deepEqual(rawOf(wrapped, 'VIKRAM RAO'), ['Fernitis']);
  const hyphen = extractInsuredMembers(pagesOf(table([PED_HEADER, splitRow('ANITA RAO', 'Loading:Fernitis', 'Pre-existing Diseases')])));
  assert.deepEqual(rawOf(hyphen, 'ANITA RAO'), ['Fernitis']);
});

test('I749 S2 must-not-read: a plain Loading:X without a PED marker, a numeric loading, NIL, or a named exclusion adds nothing', () => {
  const cases = [
    splitRow('MIRA RAO', 'Loading:Fernitis', ''),
    splitRow('MIRA RAO', 'Loading:25%'),
    splitRow('MIRA RAO', 'Loading:10'),
    splitRow('MIRA RAO', 'Loading:NIL'),
    splitRow('MIRA RAO', 'Loading:'),
    splitRow('MIRA RAO', 'Loading:Fernitis', 'Exclusion:Tolbin'),
    splitRow('MIRA RAO', 'Loading:Fernitis', 'Pre Existing Disease Waiver'),
    splitRow('MIRA RAO', 'Premium Loading:Fernitis'),
    splitRow('MIRA RAO', 'Age Loading'),
  ];
  for (const cells of cases) assert.deepEqual(rawOf(extractInsuredMembers(pagesOf(table([PED_HEADER, cells]))), 'MIRA RAO'), [], cells.join('|'));
});

test('I749 S3 the declared-PED cell still wins over a split loading line', () => {
  const result = extractInsuredMembers(pagesOf(table([PED_HEADER, ['Plan A', 'ANITA RAO', 'Pre Existing Disease', 'Loading:Fernitis', 'Glimmerosis']])));
  assert.deepEqual(rawOf(result, 'ANITA RAO'), ['Glimmerosis']);
});

test('I504 E17 a member-table PED text wins over the special-conditions table', () => {
  const memberTable = table([['Name', 'Relation', 'Pre-existing disease'], ['ANITA RAO', 'Self', 'Asthma']]);
  const result = extractInsuredMembers([{ page: 1, blocks: [memberTable, table([PED_HEADER, loadingRow('ANITA RAO', 'Fernitis')])] }]);
  assert.deepEqual(rawOf(result, 'ANITA RAO'), ['Asthma']);
});

test('I504 E18 the special-conditions table alone adds nobody', () => {
  const result = extractInsuredMembers([{ page: 4, blocks: [table([PED_HEADER, loadingRow('ANITA RAO', 'Glimmerosis')])] }]);
  assert.equal(result.members.length, 0);
  assert.deepEqual(result.warnings, ['no_members_found']);
});

test('I504 E14 a member-table PED column is unchanged', () => {
  const result = extractInsuredMembers([{ page: 1, blocks: [table([['Name', 'Relation', 'Pre-existing disease'], ['ANITA RAO', 'Self', 'Diabetes, Asthma']])] }]);
  const anita = result.members[0];
  assert.deepEqual(anita.listedConditions, ['diabetes', 'asthma']);
  assert.deepEqual(anita.listedConditionsRaw, ['Diabetes', 'Asthma']);
});

test('I504 E33 E34 E35 E36 the loading prefix is stripped only at the start of an item', () => {
  assert.deepEqual(parseListedConditions('Pre-existing Disease Loading : Zarvox Syndrome').raw, ['Zarvox Syndrome']);
  assert.deepEqual(parseListedConditions('Loading: Fernitis').raw, ['Fernitis']);
  assert.deepEqual(parseListedConditions('Fernitis loading noted').raw, ['Fernitis loading noted']);
  assert.deepEqual(parseListedConditions('Exclusion:Tolbin').raw, ['Exclusion:Tolbin']);
  assert.deepEqual(parseListedConditions('Pre Existing Disease').raw, []);
  assert.deepEqual(parseListedConditions('Loading: NIL').raw, []);
});

const ANNEXURE = name => `Member Name : ${name}\nHealth Condition : Pre Existing Disease\nHealth Conditions Elaboration\nICD CODE Description\nM25.9\nK76.0\nE78.5\nJoint disorder, unspecified\nFatty liver, other\nLipid disorder, other`;
const annexurePages = text => [{ page: 9, blocks: [paragraph(text)] }];

test('I504 A1 A2 A3 the annexure gives details, and a fallback reading only when nothing else is printed', () => {
  const details = [{ code: 'M25.9', text: 'Joint disorder, unspecified' }, { code: 'K76.0', text: 'Fatty liver, other' }, { code: 'E78.5', text: 'Lipid disorder, other' }];
  assert.deepEqual(readAnnexureConditions(annexurePages(ANNEXURE('ANITA RAO'))), [{ nameKey: 'anita rao', details }]);
  const family = [{ page: 1, blocks: [familyTable, table([PED_HEADER, loadingRow('ANITA RAO', 'Glimmerosis')])] }, ...annexurePages(`${ANNEXURE('VIKRAM RAO')}\n${ANNEXURE('ANITA RAO')}`)];
  const result = extractInsuredMembers(family);
  assert.equal(result.members.length, 3);
  const anita = result.members.find(member => member.printedName === 'ANITA RAO');
  assert.deepEqual(anita.listedConditionsRaw, ['Glimmerosis']);
  assert.deepEqual(anita.listedConditionsDetails, details);
  const vikram = result.members.find(member => member.printedName === 'VIKRAM RAO');
  assert.deepEqual(vikram.listedConditionsRaw, ['Joint disorder, unspecified', 'Fatty liver, other', 'Lipid disorder, other']);
  assert.deepEqual(vikram.listedConditions, ['other']);
});

test('I504 A4 A5 A6 A7 A8 annexure edge cases', () => {
  const unequal = readAnnexureConditions(annexurePages('Member Name : ANITA RAO\nHealth Condition : Pre Existing Disease\nICD CODE Description\nM25.9\nK76.0\nE78.5\nJoint disorder\nFatty liver\nMember Name : X'));
  assert.deepEqual(unequal[0].details, [{ code: 'M25.9', text: '' }, { code: 'K76.0', text: '' }, { code: 'E78.5', text: '' }]);
  assert.deepEqual(readAnnexureConditions(annexurePages(ANNEXURE('ANITA RAO').replace('Pre Existing Disease', 'None'))), []);
  const stranger = extractInsuredMembers([{ page: 1, blocks: [familyTable] }, ...annexurePages(ANNEXURE('KABIR SEN'))]);
  assert.equal(stranger.members.length, 3);
  for (const member of stranger.members) assert.deepEqual(member.listedConditionsDetails, []);
  const notCodes = readAnnexureConditions(annexurePages('Member Name : ANITA RAO\nHealth Condition : Pre Existing Disease\nICD CODE Description\n9\n12.5\n25-01-2024\nM2\nm25.9'));
  assert.deepEqual(notCodes, []);
  assert.equal(extractInsuredMembers(annexurePages('Member Name : ANITA RAO')).members.length, 0);
});
