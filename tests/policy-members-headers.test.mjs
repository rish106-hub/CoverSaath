// A-F5 pinning corpus: the member header can sit anywhere in a table that OCR merged from the proposer key-value table and the
// member table. Two directions, frozen before the fix: H rows must still read members, S rows must stay out. All names are
// invented (synthetic data only).
import assert from 'node:assert/strict';
import test from 'node:test';
import { extractInsuredMembers } from '../src/features/policy-members/index.js';

const row = cells => `<tr>${cells.map(cell => `<td>${cell}</td>`).join('')}</tr>`;
const table = rows => ({ tag: 'table', text: `<table>${rows.map(row).join('')}</table>` });
const read = rows => extractInsuredMembers([{ page: 1, blocks: [table(rows)] }]);
const pairsOf = result => result.members.map(member => `${member.printedName}|${member.relation}`).sort();

const KV = [
  ['Policy Holder', 'Asha Verma'], ['Policy Number', 'SYN-0001'], ['Customer ID', 'CID000111'], ['Phone', '+91 00000 00000'],
  ['Plan', 'Family Floater'], ['Sum Insured', 'Rs 5,00,000'], ['Start Date', '01/04/2026'], ['End Date', '31/03/2027'],
];
const MEMBERS = [['Asha Verma', 'Self', '41'], ['Kunal Verma', 'Son', '12']];
const EXPECTED = ['Asha Verma|self', 'Kunal Verma|son'];
const merged = (kvRows, header) => [...KV.slice(0, kvRows), header, ...MEMBERS];

// Must-still-read.
test('A-F5 H01 plain header at row 2 under a Policy Holder row reads the members', () => {
  const result = read(merged(1, ['Name', 'Relationship', 'Age']));
  assert.deepEqual(pairsOf(result), EXPECTED);
  assert.equal(result.proposer?.printedName, 'Asha Verma');
});

test('A-F5 H02 plain header at row 3 reads the members', () => {
  assert.deepEqual(pairsOf(read(merged(2, ['Name', 'Relationship', 'Age']))), EXPECTED);
});

test('A-F5 H03 Care-shape merged table, insured header at row 5 under a Proposer Details block', () => {
  const rows = [['Proposer Details', ''], ['Name', 'Ms Nisha Rao'], ['Client ID', 'CID000222'], ['Mobile No', '00000 00000'],
    ['Insured Name', 'Relationship', 'Gender', 'Date of Birth', 'Pre-Existing Disease'],
    ['Nisha Rao', 'Self', 'F', '21-07-1985', 'Nil'], ['Ishan Rao', 'Son', 'M', '05-11-2015', 'Asthma']];
  const result = read(rows);
  assert.deepEqual(pairsOf(result), ['Ishan Rao|son', 'Nisha Rao|self']);
  assert.equal(result.proposer?.printedName, 'Ms Nisha Rao');
});

test('A-F5 H04 member header at row 9 reads the members', () => {
  assert.deepEqual(pairsOf(read(merged(8, ['Member Name', 'Relationship', 'Date of Birth', 'PED Declared']))), EXPECTED);
});

test('A-F5 H05 plain header at row 5 under a Policy Holder row reads the members and keeps the proposer', () => {
  const result = read(merged(4, ['Name', 'Relationship', 'Age']));
  assert.deepEqual(pairsOf(result), EXPECTED);
  assert.equal(result.proposer?.printedName, 'Asha Verma');
});

for (const [id, label] of [['a', 'Name of the Insured Person(s)'], ['b', 'Name of Insured Persons'], ['c', 'Member Name'], ['d', 'Insured Name'], ['e', 'Name / नाम']]) {
  test(`A-F5 H06${id} header spelling "${label}" at row 5 reads the members`, () => {
    assert.deepEqual(pairsOf(read(merged(4, [label, 'Relationship to Proposer', 'Age']))), EXPECTED);
  });
}

test('A-F5 H07 "Name of the Insured Person(s)" header at row 1 with no labelled proposer reads no members (fail safe, as on main)', () => {
  const result = read([['Sl. No', 'Name of the Insured Person(s)', 'Relationship to Proposer'], ['1', 'Asha Verma', 'Self'], ['2', 'Kunal Verma', 'Son']]);
  assert.deepEqual(result.members, []);
  assert.ok(result.warnings.includes('proposer_not_member'));
});

test('A-F5 H08 bilingual "Name / नाम" header at row 1 still reads (Unicode must not break English labels)', () => {
  assert.deepEqual(pairsOf(read([['Name / नाम', 'Relationship / संबंध'], ['Asha Verma', 'Self'], ['Kunal Verma', 'Son']])), EXPECTED);
});

test('A-F5 H09 a proposer row is never a member', () => {
  const rows = [['Proposer Details', ''], ['Name', 'Ravi Menon'], ['Proposer Name', 'Ravi Menon'], ['Mobile No', '00000 00000'],
    ['Name', 'Relationship', 'Age'], ['Ravi Menon', 'Self', '45'], ['Asha Verma', 'Spouse', '38'], ['Kunal Verma', 'Son', '12']];
  const result = read(rows);
  assert.deepEqual(pairsOf(result), ['Asha Verma|spouse', 'Kunal Verma|son', 'Ravi Menon|self']);
  assert.equal(result.proposer?.printedName, 'Ravi Menon');
});

test('A-F5 H10 two Devanagari-named members with the same relation stay two members', () => {
  const result = read([['Name', 'Relationship'], ['रमेश शर्मा', 'Son'], ['सुनील शर्मा', 'Son']]);
  assert.equal(result.members.length, 2);
});

test('A-F5 H11 rows after the members of a merged table (premium, nominee block) are not members', () => {
  const rows = [...merged(4, ['Name', 'Relationship', 'Age']), ['Premium', 'Rs 14,900'], ['Nominee Details', ''],
    ['Nominee Name', 'Relationship'], ['Ravi Menon', 'Brother']];
  assert.deepEqual(pairsOf(read(rows)), EXPECTED);
});

test('A-F5 H12 "Self (Proposer)" relation in a merged table reads', () => {
  const rows = [...KV.slice(0, 4), ['Name', 'Relationship', 'Age'], ['Asha Verma', 'Self (Proposer)', '41'], ['Kunal Verma', 'Son', '12']];
  assert.deepEqual(pairsOf(read(rows)), EXPECTED);
});

test('A-F5 H13 a second plain header later in a merged table (nominee list, no heading) adds nobody', () => {
  const rows = [...merged(4, ['Name', 'Relationship', 'Age']), ['Name', 'Relationship', 'Share %'], ['Ravi Menon', 'Brother', '100']];
  assert.deepEqual(pairsOf(read(rows)), EXPECTED);
});

// Must-stay-out.
test('A-F5 S01 premium table with a Name column adds nobody, alone or merged', () => {
  const premium = [['Name', 'Age', 'Premium'], ['Asha Verma', '41', 'Rs 9,000'], ['Kunal Verma', '12', 'Rs 4,000']];
  assert.equal(read(premium).members.length, 0);
  assert.equal(read([...KV.slice(0, 4), ...premium]).members.length, 0);
});

test('A-F5 S02 nominee table adds nobody, alone or merged under a one-cell Nominee Details row', () => {
  assert.equal(read([['Nominee Name', 'Relationship', 'Share %'], ['Ravi Menon', 'Brother', '100']]).members.length, 0);
  assert.equal(read([...KV.slice(0, 4), ['Nominee Details', ''], ['Name', 'Relationship'], ['Ravi Menon', 'Brother']]).members.length, 0);
});

test('A-F5 S03 hospital and TPA lists with a name column add nobody, alone or merged', () => {
  const hospitals = [['Network Hospitals', ''], ['Name', 'City', 'Phone'], ['City Care Hospital', 'Pune', '00000']];
  const tpa = [['Name of TPA', 'Contact Person', 'Phone'], ['Sample TPA Services', 'Desk Officer', '00000']];
  assert.equal(read(hospitals).members.length, 0);
  assert.equal(read(tpa).members.length, 0);
  assert.equal(read([...KV.slice(0, 4), ...hospitals, ...tpa]).members.length, 0);
});

test('A-F5 S04 medical table without a relation column adds nobody', () => {
  assert.equal(read([['Sl No', 'Name', 'DOB', 'Pre-existing Disease'], ['1', 'Asha Verma', '01/01/1985', 'Asthma']]).members.length, 0);
  assert.equal(read([...KV.slice(0, 4), ['Sl No', 'Name', 'DOB', 'Pre-existing Disease'], ['1', 'Asha Verma', '01/01/1985', 'Asthma']]).members.length, 0);
});

test('A-F5 S05 claims-history table with a Patient Name column in a merged table adds nobody', () => {
  const rows = [...KV.slice(0, 4), ['Claim No', 'Patient Name', 'Relationship', 'Amount'], ['CL-01', 'Asha Verma', 'Self', 'Rs 20,000']];
  assert.equal(read(rows).members.length, 0);
});

test('A-F5 S06 a prose row naming relationship is not a header', () => {
  assert.equal(read([['Name and relationship of the insured shall be as per the proposal form'], ['Asha Verma', 'Self']]).members.length, 0);
});

test('A-F5 S07 a key-value row holding a name and relation pair is not a header for the rows under it', () => {
  const rows = [...KV.slice(0, 4), ['Name of Insured', 'Asha Verma', 'Relationship', 'Self'], ['Date of Birth', '01/01/1985', 'Age', '41'], ['Occupation', 'Teacher', 'Gender', 'F']];
  const names = read(rows).members.map(member => member.printedName);
  assert.ok(!names.includes('Date of Birth') && !names.includes('Occupation'), names.join(','));
});

// Review round (F rows): a table that became readable only through the deep header, the key-value preamble or a new insured-persons
// label is read only when the printed proposer is one of the insured members. A proposer who is not insured leaves the holding unread,
// which is what the privacy gate did before A-F5, so no proposer name reaches a model unmasked.
const readTables = tables => extractInsuredMembers([{ page: 1, blocks: tables.map(table) }]);
const FAMILY = [['Sita Verma', 'Daughter', '9'], ['Ravi Verma', 'Son', '12']];
const HOLDER_KV = [['Policy Holder', 'Anil Verma'], ['Policy Number', 'SYN-0002'], ['Customer ID', 'CID000333'], ['Phone', '+91 00000 00001']];

test('A-F5 F01 deep header, proposer is not an insured member: no members and a warning', () => {
  const result = read([...HOLDER_KV, ['Name', 'Relationship', 'Age'], ...FAMILY]);
  assert.deepEqual(result.members, []);
  assert.ok(result.warnings.includes('proposer_not_member'));
});

test('A-F5 F02 header at row 2 under one key-value row, proposer not insured: no members and a warning', () => {
  const result = read([HOLDER_KV[0], ['Name', 'Relationship', 'Age'], ...FAMILY]);
  assert.deepEqual(result.members, []);
  assert.ok(result.warnings.includes('proposer_not_member'));
});

const GOPAL_KV = [['Proposer Name', 'Mr. Gopal Sinha'], ['Contact No', '00000 00002']];
const SINHA_HEADER = ['Name of the Insured Person(s)', 'Relationship'];

test('A-F5 F03 proposer table then a "Name of the Insured Person(s)" table without the proposer: no members and a warning', () => {
  const result = readTables([GOPAL_KV, [SINHA_HEADER, ['Uma Sinha', 'Mother'], ['Nikhil Sinha', 'Son']]]);
  assert.deepEqual(result.members, []);
  assert.ok(result.warnings.includes('proposer_not_member'));
});

test('A-F5 F04 same as F03 with the proposer as a Self row (honorific ignored): three members, no warning', () => {
  const result = readTables([GOPAL_KV, [SINHA_HEADER, ['Gopal Sinha', 'Self'], ['Uma Sinha', 'Mother'], ['Nikhil Sinha', 'Son']]]);
  assert.deepEqual(pairsOf(result), ['Gopal Sinha|self', 'Nikhil Sinha|son', 'Uma Sinha|mother']);
  assert.ok(!result.warnings.includes('proposer_not_member'));
});

test('A-F5 F05 deep header, Policy Holder cell is not a name: no members and a warning', () => {
  const result = read([['Policy Holder', '12345'], ...HOLDER_KV.slice(1), ['Name', 'Relationship', 'Age'], ...MEMBERS]);
  assert.deepEqual(result.members, []);
  assert.ok(result.warnings.includes('proposer_not_member'));
});

test('A-F5 F06 deep header, key-value rows print no party label: no labelled proposer, so no members', () => {
  const result = read([['Policy Number', 'SYN-0003'], ['Plan', 'Family Floater'], ['Sum Insured', 'Rs 5,00,000'], ['Start Date', '01/04/2026'], ['Name', 'Relationship', 'Age'], ...MEMBERS]);
  assert.deepEqual(result.members, []);
  assert.ok(result.warnings.includes('proposer_not_member'));
});

test('A-F5 F07 a member row with an empty relation under a key-value preamble is still read', () => {
  const result = read([['Plan', 'Optima'], ['Name', 'Relationship'], ['Sunil Kumar', 'Self'], ['Kavita Kumar', '']]);
  assert.deepEqual(result.members.map(member => member.printedName).sort(), ['Kavita Kumar', 'Sunil Kumar']);
});

test('A-F5 F08 a label in the name cell next to a relation word is not a member', () => {
  const result = read([...KV.slice(0, 4), ['Name', 'Relationship', 'Age'], ...MEMBERS, ['Member ID', 'Son', '12']]);
  assert.deepEqual(pairsOf(result), EXPECTED);
});

test('A-F5 F09 a Proposer Address row is not the proposer name', () => {
  const result = read([['Policy Number', 'SYN-0004'], ['Proposer Address', 'Rose Villa Pune'], ['Proposer Name', 'Asha Verma'], ['Phone', '+91 00000 00003'], ['Name', 'Relationship', 'Age'], ...MEMBERS]);
  assert.equal(result.proposer?.printedName, 'Asha Verma');
  assert.deepEqual(pairsOf(result), EXPECTED);
});

test('A-F5 F10 plain header at row 1 and a separate proposer table that is not a member: members still read (rule not widened)', () => {
  const result = readTables([[HOLDER_KV[0], HOLDER_KV[3]], [['Name', 'Relationship', 'Age'], ...FAMILY]]);
  assert.deepEqual(pairsOf(result), ['Ravi Verma|son', 'Sita Verma|daughter']);
});

// Re-review round: a proposer printed only in a greeting is not a labelled proposer, so a newly readable table without one stays unread.
const GREETING = { tag: 'paragraph', text: 'Dear Harish Malhotra, thank you for choosing us.' };
const readWithGreeting = tables => extractInsuredMembers([{ page: 1, blocks: [GREETING, ...tables.map(table)] }]);
const DEPENDANTS = [['Tara Malhotra', 'Daughter', '9'], ['Kabir Malhotra', 'Son', '12']];

test('A-F5 F11 greeting-only proposer over a deep-header table of non-proposer members: no members', () => {
  const result = readWithGreeting([[['Policy Number', 'SYN-0005'], ['Plan', 'Family Floater'], ['Sum Insured', 'Rs 5,00,000'], ['Start Date', '01/04/2026'], ['Name', 'Relationship', 'Age'], ...DEPENDANTS]]);
  assert.deepEqual(result.members, []);
  assert.ok(result.warnings.includes('proposer_not_member'));
});

test('A-F5 F12 greeting-only proposer over a "Names of Insured Persons" table: no members', () => {
  const result = readWithGreeting([[['Names of Insured Persons', 'Relationship', 'Age'], ...DEPENDANTS]]);
  assert.deepEqual(result.members, []);
  assert.ok(result.warnings.includes('proposer_not_member'));
});

test('A-F5 F13 old-label top-3 table with no party row and a greeting reads exactly what the base parser read', () => {
  const result = readWithGreeting([[['Plan', 'Optima'], ['Name', 'Relationship'], ['Sunil Kumar', 'Self'], ['Kavita Kumar', '']]]);
  assert.deepEqual(result.members.map(member => `${member.printedName}|${member.relationPrinted}`), ['Sunil Kumar|Self', 'Kavita Kumar|']);
});
