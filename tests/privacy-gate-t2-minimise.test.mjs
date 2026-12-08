import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatTokenScope, gateText, gateTextForHousehold, hasUnresolvedPlaceholder } from '../src/features/ai-analysis/privacy-evidence-gate.js';

// r29 F3-T2 (gate v14): pinned gate rows (design §7.1-§7.2, fix round 1, re-review F2-F3). Synthetic names and ids only.
// Each row runs through the household gate (members loaded only for the F5 rows) and through gateText with no known identifiers.
const MEMBERS = [{ kind: 'NAME', value: 'Anil Mehra' }, { kind: 'NAME', value: 'Kavya Placeholder' }];
const household = async (text, members = []) => {
  try { return (await gateTextForHousehold(text, { householdId: 'hh-t2', loadKnownIdentifiers: async () => members })).gated.text; } catch (error) { return `THROW ${error.code}`; }
};
const plain = text => { try { return gateText(text, { knownIdentifiers: [] }).text; } catch (error) { return `THROW ${error.code}`; } };

// [id, kind, input, members, household output, gateText output]
const ROWS = [
  ["F1-m1","mask","Claim ref CLM-2023-7781 3 bills","none","Claim ref: {{IDENTIFIER_1}} 3 bills","Claim ref: <IDENTIFIER_1> 3 bills"],
  ["F1-m2","mask","Ref No: CLM-2023-7781 9876 more","none","Ref No: CLM-{{GOV_ID_1}} more","Ref No: CLM-<GOV_ID_1> more"],
  ["F1-m3","mask","Ref: CLM-2023-7781\n45000 approved","none","Ref: {{IDENTIFIER_1}}\n45000 approved","Ref: <IDENTIFIER_1>\n45000 approved"],
  ["F1-k1","keep","Reference 6955-3809 7116","none","Reference {{GOV_ID_1}}","Reference <GOV_ID_1>"],
  ["F1-k2","keep","Ref: 2345 6789 0124","none","Ref: {{GOV_ID_1}}","Ref: <GOV_ID_1>"],
  ["F1-k3","keep","Ref: Section 4.2.1","none","Ref: Section 4.2.1","Ref: Section 4.2.1"],
  ["F1-k4","keep","Reference 2.1 above applies","none","Reference 2.1 above applies","Reference 2.1 above applies"],
  ["F1-k5","keep","Reference: ICD-10 C50","none","Reference: ICD-10 C50","Reference: ICD-10 C50"],
  ["F2-m1","mask","Ref: CLM‑2023‑7781","none","Ref: {{IDENTIFIER_1}}","Ref: <IDENTIFIER_1>"],
  ["F2-m2","mask","Ref: CLM 2023 7781","none","Ref: {{IDENTIFIER_1}}","Ref: <IDENTIFIER_1>"],
  ["F2-m3","mask","Docket No: DK 778899 22","none","Docket No: {{IDENTIFIER_1}}","Docket No: <IDENTIFIER_1>"],
  ["F2-k1","keep","with reference to 2023 rules","none","with reference to 2023 rules","with reference to 2023 rules"],
  ["F2-k2","keep","Ref: Page 12","none","Ref: Page 12","Ref: Page 12"],
  ["F2-k3","keep","reference 2023","none","reference 2023","reference 2023"],
  ["F3-m1","mask","my claim reference is CLM-2023-7781","none","my claim reference: {{IDENTIFIER_1}}","my claim reference: <IDENTIFIER_1>"],
  ["F3-m2","mask","Claim Ref: \"CLM-2023-7781\"","none","Claim Ref: {{IDENTIFIER_1}}\"","Claim Ref: <IDENTIFIER_1>\""],
  ["F3-m3","mask","Claim Ref (CLM-2023-7781)","none","Claim Ref: {{IDENTIFIER_1}})","Claim Ref: <IDENTIFIER_1>)"],
  ["F3-k1","keep","reference is attached below","none","reference is attached below","reference is attached below"],
  ["F3-k2","keep","the claim reference was not received","none","the claim reference was not received","the claim reference was not received"],
  ["F3-k3","keep","Reference is \"ABC\" only","none","Reference is \"ABC\" only","Reference is \"ABC\" only"],
  ["F4-m1","mask","Consultant Surgeon Anil Kapoor","none","Consultant Surgeon {{PERSON_1}}","Consultant Surgeon <NAME_1>"],
  ["F4-m2","mask","Doctor Anil Kapoor Surgeon Ravi Mehta","none","Doctor {{PERSON_1}} Surgeon {{PERSON_2}}","Doctor <NAME_1> Surgeon <NAME_2>"],
  ["F4-k1","keep","Consultant Surgeon fees","none","Consultant Surgeon fees","Consultant Surgeon fees"],
  ["F4-k2","keep","Consultant Physician Visit Charges","none","Consultant Physician Visit Charges","Consultant Physician Visit Charges"],
  ["F4-k3","keep","Wife Daughter Son Father Mother","none","Wife Daughter Son Father Mother","Wife Daughter Son Father Mother"],
  ["F5-m1","mask","Treating doctor Anil Kapoor","members","Treating doctor {{PERSON_1}}","Treating doctor <NAME_1>"],
  ["F5-m2","mask","Treating doctor Dr Anil Kapoor and consultant Ravi Synthetic agreed.","members","Treating doctor Dr {{PERSON_1}} and consultant {{PERSON_2}} agreed.","Treating doctor Dr <NAME_1> and consultant <NAME_2> agreed."],
  ["F5-m3","mask","Dr. Anil Kapoor","members","Dr {{PERSON_1}}","Dr <NAME_1>"],
  ["F5-k1","keep","my wife Kavya Placeholder","members","my wife {{PERSON_1}}","my wife <NAME_1>"],
  ["F5-k2","keep","Daughter Kavya needs surgery","members","Daughter {{PERSON_1}} needs surgery","Daughter Kavya needs surgery"],
  ["F5-k3","keep","MRS. KAVYA PLACEHOLDER is the proposer","members","MRS. {{PERSON_1}} is the proposer","MRS <NAME_1> is the proposer"],
  ["F5-k4","keep","Mr Anil asked about cover","members","Mr {{PERSON_1}} asked about cover","Mr <NAME_1> asked about cover"],
  ["F6-m1","mask","Doctor: A.K. Sharma","none","Doctor: {{PERSON_1}}","Doctor: <NAME_1>"],
  ["F6-m2","mask","Treating Doctor:\nAnil Kapoor","none","Treating Doctor:\n{{PERSON_1}}","Treating Doctor:\n<NAME_1>"],
  ["F6-m3","mask","mother-in-law Sunita Devi","none","mother-in-law {{PERSON_1}}","mother-in-law <NAME_1>"],
  ["F6-m4","mask","Doctor in charge Anil Kapoor","none","Doctor in charge {{PERSON_1}}","Doctor in charge <NAME_1>"],
  ["F6-m5","mask","Doctor-in-charge: Anil Kapoor","none","Doctor-in-charge: {{PERSON_1}}","Doctor-in-charge: <NAME_1>"],
  ["F6-m6","mask","Physician-in-charge: Anil Kapoor","none","Physician-in-charge: {{PERSON_1}}","Physician-in-charge: <NAME_1>"],
  ["F6-k1","keep","Mother-in-law is covered","none","Mother-in-law is covered","Mother-in-law is covered"],
  ["F6-k2","keep","Doctor in charge of the ward","none","Doctor in charge of the ward","Doctor in charge of the ward"],
  ["F6-k3","keep","Treating Doctor certificate","none","Treating Doctor certificate","Treating Doctor certificate"],
  ["TF-k1","keep","TPA No. 1800-425-2255","none","TPA No. 1800-425-2255","TPA No. 1800-425-2255"],
  ["TF-k2","keep","Claim intimation number: 1800-102-4488","none","Claim intimation number: 1800-102-4488","Claim intimation number: 1800-102-4488"],
  ["TF-m1","mask","Claim reference: 1800123456789","none","Claim reference: {{IDENTIFIER_1}}","Claim reference: <IDENTIFIER_1>"],
  ["TF-m2","mask","Claim reference: 180012345","none","Claim reference: {{IDENTIFIER_1}}","Claim reference: <IDENTIFIER_1>"],
  ["TF-m3","mask","Cashless request number 18002666","none","Cashless request number: {{IDENTIFIER_1}}","Cashless request number: <IDENTIFIER_1>"],
  ["RF-1","refuse","Ref: 4111 1111 1111 1111","none","THROW RESTRICTED_EVIDENCE","THROW RESTRICTED_EVIDENCE"],
];
for (const [id, kind, input, who, hhOut, gtOut] of ROWS) {
  test(`${id} (${kind}): ${JSON.stringify(input)}`, async () => {
    assert.equal(await household(input, who === 'members' ? MEMBERS : []), hhOut);
    assert.equal(plain(input), gtOut);
  });
}

test('F5-k1 the member token rehydrates to the member name', async () => {
  const out = await gateTextForHousehold('my wife Kavya Placeholder', { householdId: 'hh-t2', loadKnownIdentifiers: async () => MEMBERS });
  assert.equal(out.gated.text, 'my wife {{PERSON_1}}');
  assert.equal(out.rehydrate('{{PERSON_1}}'), 'Kavya Placeholder');
});

// A36 class (owner decision O2): a reference id whose digit tail joins a government-id, phone or ABHA run steps aside, so the output equals
// base (the run is masked as that kind); the three controls (count, amount, next line) keep the reference mask.
const A36 = [
  ["aadhaar-444","Ref No: CLM-2023-7781 9876 more","Ref No: CLM-{{GOV_ID_1}} more"],
  ["aadhaar-444b","Ref No: CLM-2345 6789 0124 more","Ref No: CLM-{{GOV_ID_1}} more"],
  ["aadhaar-444c","Ref No: AB/2345/6789 0124 more","Ref No: AB/{{GOV_ID_1}} more"],
  ["aadhaar-12","Ref No: CLM-234567890124 more","Ref No: {{IDENTIFIER_1}} more"],
  ["card-4444","Ref No: CLM-4111-1111 1111 1111 more","THROW RESTRICTED_EVIDENCE"],
  ["phone-55","Ref No: CLM-98765 43210 more","Ref No: CLM-{{PHONE_1}} more"],
  ["phone-10","Ref No: TKT-9876543210 more","Ref No: {{IDENTIFIER_1}} more"],
  ["phone-334","Ref No: CLM-987 654 3210 more","Ref No: CLM-{{PHONE_1}} more"],
  ["phone-plus","Ref No: CLM-91 98765 43210 more","Ref No: CLM-{{PHONE_1}} more"],
  ["abha-2444","Ref No: CLM-91 2345 6789 0123 more","Ref No: CLM-{{HEALTH_ID_1}} more"],
  ["abha-14","Ref No: CLM-9123 4567 8901 23 more","Ref No: CLM-{{HEALTH_ID_1}} more"],
  ["control-count","Ref No: CLM-2023-7781 3 more","Ref No: {{IDENTIFIER_1}} 3 more"],
  ["control-amount","Ref No: CLM-2023-7781 25000 more","Ref No: {{IDENTIFIER_1}} 25000 more"],
  ["control-newline","Ref No: CLM-2023-7781\n45000 more","Ref No: {{IDENTIFIER_1}}\n45000 more"],
];
for (const [shape, input, expected] of A36) {
  test(`A36 ${shape}: ${JSON.stringify(input)}`, async () => {
    const out = await household(input);
    assert.equal(out, expected);
    if (shape.startsWith('control')) assert.match(out, /\{\{IDENTIFIER_1\}\}/);
  });
}

test('AAD-022 shape: a spaced 12-digit run after a reference label stays a GOV_ID token', async () => {
  assert.equal(await household('Ref: 2345 6789 0124'), 'Ref: {{GOV_ID_1}}');
});

// Residuals (design §4), pinned as documented leaks: each asserts today's output. A change here needs the residual table updated.
// B02/B50 lower-case names; B24 label and relation split with a member first name (owner O6); B07 stop word; B09 two-word floor;
// B16 no separator after "practitioner"; A13 dash plus space; A14 glued label; A18 digits-only id before a digit; A24 6-digit floor.
const RESIDUALS = [
  ["B02","treating doctor anil kapoor advised surgery.","none","treating doctor anil kapoor advised surgery."],
  ["B50","Doctor Anil kapoor","none","Doctor Anil kapoor"],
  ["B24","patient Anil Kapoor admitted","members","patient {{PERSON_1}} Kapoor admitted"],
  ["B07","Witness Signature Ravi Kumar","none","Witness Signature Ravi Kumar"],
  ["B09","Surgeon Kapoor operated on my mother.","none","Surgeon Kapoor operated on my mother."],
  ["B16","general practitioner Anil Kapoor","none","general practitioner Anil Kapoor"],
  ["A13","Ref: CLM– 2023–7781","none","Ref: CLM– 2023–7781"],
  ["A14","Ref.No.CLM20237781","none","Ref.No.CLM20237781"],
  ["A18","Ref No 44556677 2 pages","none","Ref No 44556677 2 pages"],
  ["A24","claim reference 778812","none","claim reference 778812"],
];
for (const [id, input, who, expected] of RESIDUALS) {
  test(`residual ${id} (documented leak, not fixed in T2): ${JSON.stringify(input)}`, async () => {
    assert.equal(await household(input, who === 'members' ? MEMBERS : []), expected);
  });
}

// T2c release check (§7.2). Fix round 1 (F-R1) catches a bare token kind with an index in single or unbalanced brackets, so "{PERSON_1}" and
// "[PERSON_1" moved from the §7.2 pass list to the fail list.
const MUST_FAIL = ['{{PERSON_2}} is covered', 'see {{ PERSON_7 }}', '｛｛PERSON_7｝｝', '{\u200B{IDENTIFIER_1}}', '{{IDENTIFIER_1}}', '{{PASSAGE_PERSON_1}}', '{{PASSAGE_NAME_1}}', '<NAME_1>', '<IDENTIFIER_3>', '<GOV_ID_1>', '<NAME:0123456789abcdef>', '[NAME_1] is listed', '{{DATE_1}}', '{{S1_PERSON_1}}', '{{person_1}}', '{{}}', '{PERSON_1}', '[PERSON_1',
  // Re-review F3: upper-case spaced, hyphen and joined forms.
  'PERSON 2', 'PERSON-2', 'PERSON2', '[PERSON 2]', 'PERSON__2'];
const MUST_PASS = ['Knee replacement is covered after 24 months.', '[member:spouse] is covered', 'that member is listed', 'Room rent up to 1% of the sum insured.', 'Stay < 24 hours > day care', 'Section 4.2 {a} applies', 'a { b } c', '',
  'Person 2 of the policy', 'person 2', 'Room 2'];
for (const text of MUST_FAIL) test(`release check flags ${JSON.stringify(text)}`, () => { assert.equal(hasUnresolvedPlaceholder(text), true); });
for (const text of MUST_PASS) test(`release check passes ${JSON.stringify(text)}`, () => { assert.equal(hasUnresolvedPlaceholder(text), false); });

// Re-review F2: the unminted {{PERSON_n}} exemption takes no leading zero.
test('F2: {{PERSON_02}} and {{PERSON_002}} fail closed in a scope; an unminted {{PERSON_2}} stays exempt', () => {
  const scope = createChatTokenScope();
  assert.equal(hasUnresolvedPlaceholder('About {{PERSON_02}}.', { tokenScope: scope }), true);
  assert.equal(hasUnresolvedPlaceholder('About {{PERSON_002}}.', { tokenScope: scope }), true);
  assert.equal(hasUnresolvedPlaceholder('About {{PERSON_2}}.', { tokenScope: scope }), false);
});

test('T2c scope: one turn numbering across question and history; rehydrate restores only the question tokens', async () => {
  const members = async () => [{ kind: 'NAME', value: 'Kavya Placeholder' }];
  const scope = createChatTokenScope();
  const question = await gateTextForHousehold('Is knee covered? Kavya needs it. Dr Ravi Kumar said so.', { householdId: 'hh-t2', loadKnownIdentifiers: members, tokenScope: scope });
  assert.equal(question.gated.text, 'Is knee covered? {{PERSON_1}} needs it. Dr {{PERSON_2}} said so.');
  const history = await gateTextForHousehold('Dr Sunil Rao saw Kavya Placeholder.', { householdId: 'hh-t2', loadKnownIdentifiers: members, tokenScope: scope });
  assert.equal(history.gated.text, 'Dr {{PERSON_3}} saw {{PERSON_1}}.');
  assert.equal(question.rehydrate('{{PERSON_1}} and {{PERSON_2}} and {{PERSON_3}}'), 'Kavya Placeholder and Ravi Kumar and {{PERSON_3}}');
});

test('T2c scope: a plain object as tokenScope is refused', async () => {
  await assert.rejects(gateTextForHousehold('x y', { householdId: 'hh-t2', loadKnownIdentifiers: async () => [], tokenScope: { counters: new Map(), assigned: new Map(), originals: new Map() } }), error => error.code === 'PRIVACY_GATE_MALFORMED');
});

test('T2c scope: without tokenScope the output is byte-identical to a call without the option', async () => {
  for (const [, , input, who] of ROWS.filter(row => row[1] !== 'refuse')) {
    const loader = async () => (who === 'members' ? MEMBERS : []);
    const a = await gateTextForHousehold(input, { householdId: 'hh-t2', loadKnownIdentifiers: loader });
    const b = await gateTextForHousehold(input, { householdId: 'hh-t2', loadKnownIdentifiers: loader, tokenScope: null });
    assert.equal(a.gated.text, b.gated.text);
  }
});
