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

test('A-F5 H07 "Name of the Insured Person(s)" header at row 1 reads the members', () => {
  assert.deepEqual(pairsOf(read([['Sl. No', 'Name of the Insured Person(s)', 'Relationship to Proposer'], ['1', 'Asha Verma', 'Self'], ['2', 'Kunal Verma', 'Son']])), EXPECTED);
});

test('A-F5 H08 bilingual "Name / नाम" header at row 1 still reads (Unicode must not break English labels)', () => {
  assert.deepEqual(pairsOf(read([['Name / नाम', 'Relationship / संबंध'], ['Asha Verma', 'Self'], ['Kunal Verma', 'Son']])), EXPECTED);
});

test('A-F5 H09 a proposer row is never a member', () => {
  const rows = [['Proposer Details', ''], ['Name', 'Ravi Menon'], ['Proposer Name', 'Ravi Menon'], ['Mobile No', '00000 00000'],
    ['Name', 'Relationship', 'Age'], ['Asha Verma', 'Spouse', '38'], ['Kunal Verma', 'Son', '12']];
  const result = read(rows);
  assert.deepEqual(pairsOf(result), ['Asha Verma|spouse', 'Kunal Verma|son']);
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
