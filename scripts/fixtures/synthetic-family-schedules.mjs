// Eleven synthetic family policy schedules, each in a different member-table layout, as Sarvam-shaped block pages
// ([{ page, blocks: [{ tag, text }] }], tables as <table><tr><td> HTML exactly as tableRows in
// src/features/ai-analysis/eval-extractor.js reads them) plus the member list each layout must yield.
// Why it exists: stage S1 (member extraction from a schedule) needs layout variety to be testable with no real data
// and no provider spend. Every insurer, person and number is invented; the names come from one fixed allowed list.
// `relation` uses the closed vocabulary in src/contracts/member-relationships.js. Terms the schedule prints that the
// vocabulary lacks (Child, Parent, Wife, Husband, Patni, Beta, Proposer) map as the T0.2 eval file pins.
// Output is plain constant data: no clock, no randomness, so two imports are identical.

const row = cells => `<tr>${cells.map(cell => `<td>${cell}</td>`).join('')}</tr>`;
const table = rows => `<table>${rows.map(row).join('')}</table>`;
const block = (tag, text) => ({ tag, text });
const member = (name, relation, page, ped = []) => ({ name, relation, ped, page });

export const LAYOUTS = [
  {
    id: 'L1',
    insurer: 'Northwind Health-style (synthetic)',
    // Member table split across pages 1-2: the header row exists only on page 1, page 2 continues with bare rows.
    pages: [
      { page: 1, blocks: [
        block('headline', 'Northwind Health-style (synthetic) - Family Floater Policy Schedule'),
        block('paragraph', 'Policy number: SYN-100001'),
        block('table', table([
          ['Sr No', 'Insured Name', 'Relationship', 'Age', 'Pre-existing Condition'],
          ['1', 'Ravi Verma', 'Self', '42', 'None'],
          ['2', 'Asha Verma', 'Spouse', '39', 'None'],
          ['3', 'Kabir Verma', 'Son', '12', 'None'],
        ])),
      ] },
      { page: 2, blocks: [
        block('table', table([
          ['4', 'Sunita Verma', 'Mother', '66', 'Diabetes Mellitus'],
        ])),
        block('paragraph', 'Sum insured: Rs. 5,00,000 floater'),
      ] },
    ],
    members: [
      member('Ravi Verma', 'self', 1), member('Asha Verma', 'spouse', 1), member('Kabir Verma', 'son', 1),
      member('Sunita Verma', 'mother', 2, ['Diabetes Mellitus']),
    ],
  },
  {
    id: 'L2',
    insurer: 'Harborline Care-style (synthetic)',
    pages: [
      { page: 1, blocks: [
        block('headline', 'Harborline Care-style (synthetic) - Policy Schedule'),
        block('paragraph', 'Policy number: SYN-100002'),
        block('table', table([
          ['Name of Insured', 'Relation to Proposer', 'Age'],
          ['Arjun Iyer', 'Self', '45'],
          ['Meera Iyer', 'Wife', '41'],
          ['Leela Iyer', 'Daughter', '9'],
          ['Biju Thomas', 'Father-in-law', '70'],
        ])),
      ] },
    ],
    members: [
      member('Arjun Iyer', 'self', 1), member('Meera Iyer', 'spouse', 1), member('Leela Iyer', 'daughter', 1),
      member('Biju Thomas', 'in_law', 1),
    ],
  },
  {
    id: 'L3',
    insurer: 'Crestview Assurance-style (synthetic)',
    pages: [
      { page: 1, blocks: [
        block('headline', 'Crestview Assurance-style (synthetic) - Schedule of Insured Persons'),
        block('paragraph', 'Policy number: SYN-100003'),
        block('table', table([
          ['Insured Person', 'Relationship', 'Age'],
          ['Nazia Qureshi', 'Self', '36'],
          ['Farhan Qureshi', 'Husband', '38'],
          ['Imran Qureshi', 'Son', '6'],
        ])),
      ] },
    ],
    members: [
      member('Nazia Qureshi', 'self', 1), member('Farhan Qureshi', 'spouse', 1), member('Imran Qureshi', 'son', 1),
    ],
  },
  {
    id: 'L4',
    insurer: 'Meridian General-style (synthetic)',
    // Transposed table: one column per insured person, labels in the first column.
    pages: [
      { page: 1, blocks: [
        block('headline', 'Meridian General-style (synthetic) - Members Covered'),
        block('paragraph', 'Policy number: SYN-100004'),
        block('table', table([
          ['Insured Name', 'Joydeep Das', 'Paromita Das', 'Ananya Das', 'Harjit Sandhu'],
          ['Relationship', 'Self', 'Spouse', 'Mother', 'Father'],
          ['Age', '47', '44', '71', '74'],
        ])),
      ] },
    ],
    members: [
      member('Joydeep Das', 'self', 1), member('Paromita Das', 'spouse', 1), member('Ananya Das', 'mother', 1),
      member('Harjit Sandhu', 'father', 1),
    ],
  },
  {
    id: 'L5',
    insurer: 'Silverleaf Health-style (synthetic)',
    pages: [
      { page: 1, blocks: [
        block('headline', 'Silverleaf Health-style (synthetic) - Policy Schedule'),
        block('paragraph', 'Policy number: SYN-100005'),
        block('table', table([
          ['Role', 'Name', 'Age'],
          ['Proposer', 'Vikram Rao', '43'],
          ['Spouse', 'Sneha Rao', '40'],
          ['Son', 'Joydeep Das', '14'],
          ['Daughter', 'Tara Rao', '10'],
        ])),
      ] },
    ],
    members: [
      member('Vikram Rao', 'self', 1), member('Sneha Rao', 'spouse', 1), member('Joydeep Das', 'son', 1),
      member('Tara Rao', 'daughter', 1),
    ],
  },
  {
    id: 'L6',
    insurer: 'Lakeshore Mutual-style (synthetic)',
    // No table: members are a numbered paragraph list, one block per person.
    pages: [
      { page: 1, blocks: [
        block('headline', 'Lakeshore Mutual-style (synthetic) - Insured Members'),
        block('paragraph', 'Policy number: SYN-100006'),
        block('paragraph', '1. Gurpreet Sandhu - Self - age 40'),
        block('paragraph', '2. Harjit Sandhu - Spouse - age 38'),
        block('paragraph', '3. Kabir Verma - Son - age 8'),
      ] },
    ],
    members: [
      member('Gurpreet Sandhu', 'self', 1), member('Harjit Sandhu', 'spouse', 1), member('Kabir Verma', 'son', 1),
    ],
  },
  {
    id: 'L7',
    insurer: 'Riverbend Health-style (synthetic)',
    // The proposer pays but is not insured: only the two parents are members.
    pages: [
      { page: 1, blocks: [
        block('headline', 'Riverbend Health-style (synthetic) - Parents Policy Schedule'),
        block('paragraph', 'Policy number: SYN-100007'),
        block('paragraph', 'Proposer (premium payer, not insured): Farhan Qureshi'),
        block('table', table([
          ['Insured Name', 'Relationship to Proposer', 'Age'],
          ['Nazia Qureshi', 'Mother', '64'],
          ['Imran Qureshi', 'Father', '68'],
        ])),
      ] },
    ],
    members: [
      member('Nazia Qureshi', 'mother', 1), member('Imran Qureshi', 'father', 1),
    ],
  },
  {
    id: 'L8',
    insurer: 'Sundial Care-style (synthetic)',
    // Hinglish relationship labels (Patni = wife, Beta = son).
    pages: [
      { page: 1, blocks: [
        block('headline', 'Sundial Care-style (synthetic) - Bima Suchi'),
        block('paragraph', 'Policy number: SYN-100008'),
        block('table', table([
          ['Naam', 'Rishta', 'Umar'],
          ['Gurpreet Sandhu', 'Self', '41'],
          ['Harjit Sandhu', 'Patni', '39'],
          ['Kabir Verma', 'Beta', '7'],
        ])),
      ] },
    ],
    members: [
      member('Gurpreet Sandhu', 'self', 1), member('Harjit Sandhu', 'spouse', 1), member('Kabir Verma', 'son', 1),
    ],
  },
  {
    id: 'L9',
    insurer: 'Ironbark Health-style (synthetic)',
    // Child and Parent do not say son/daughter or mother/father, so both map to other.
    pages: [
      { page: 1, blocks: [
        block('headline', 'Ironbark Health-style (synthetic) - Policy Schedule'),
        block('paragraph', 'Policy number: SYN-100009'),
        block('table', table([
          ['Insured Name', 'Relationship', 'Age'],
          ['Sneha Rao', 'Self', '39'],
          ['Vikram Rao', 'Spouse', '42'],
          ['Tara Rao', 'Child', '11'],
          ['Biju Thomas', 'Parent', '69'],
        ])),
      ] },
    ],
    members: [
      member('Sneha Rao', 'self', 1), member('Vikram Rao', 'spouse', 1), member('Tara Rao', 'other', 1),
      member('Biju Thomas', 'other', 1),
    ],
  },
  {
    id: 'L10',
    insurer: 'Quillstone Health-style (synthetic)',
    // Page 1 is a scanned cover (the PDF draws it as one image, so it holds no members); the member table is on page 2.
    pages: [
      { page: 1, blocks: [
        block('headline', 'Quillstone Health-style (synthetic) - Policy Cover'),
        block('paragraph', 'Policy number: SYN-100010'),
        block('paragraph', 'Insured members are listed on page 2'),
      ] },
      { page: 2, blocks: [
        block('table', table([
          ['Insured Name', 'Relationship', 'Age'],
          ['Meera Iyer', 'Self', '37'],
          ['Arjun Iyer', 'Spouse', '39'],
        ])),
      ] },
    ],
    members: [
      member('Meera Iyer', 'self', 2), member('Arjun Iyer', 'spouse', 2),
    ],
  },
  {
    id: 'L11',
    insurer: 'Oakridge General-style (synthetic)',
    // Only a nominee, an agent and a TPA contact are named; none is an insured member, so zero members.
    pages: [
      { page: 1, blocks: [
        block('headline', 'Oakridge General-style (synthetic) - Policy Contacts'),
        block('paragraph', 'Policy number: SYN-100011'),
        block('table', table([
          ['Role', 'Name'],
          ['Nominee', 'Gurpreet Sandhu'],
          ['Agent', 'Harjit Sandhu'],
          ['TPA contact', 'Paromita Das'],
        ])),
      ] },
    ],
    members: [],
  },
];
