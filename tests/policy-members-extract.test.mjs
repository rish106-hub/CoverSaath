// Tests for the layout-robust insured-member extractor (T1.1). Expected members come from the synthetic fixture file
// (scripts/fixtures/synthetic-family-schedules.mjs); layouts the fixture file does not hold (medical-history table, inline PED
// line, insured-since column, premium table, adversarial blocks) are built here from the same invented names.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { LAYOUTS } from '../scripts/fixtures/synthetic-family-schedules.mjs';
import { MEMBER_RELATIONSHIPS } from '../src/contracts/member-relationships.js';
import { extractInsuredMembers, mapPrintedRelation, parseListedConditions } from '../src/features/policy-members/index.js';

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
