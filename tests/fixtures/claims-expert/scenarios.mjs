// Claims-expert answer key (#500), v2 (#502 round 2: term topics, primary flag, S1 reason order). Stage 3 route-engine (#502) spec as pure data.
// Synthetic only: invented insurers, 'Hospital Hn' strings, no real people, plans or policy text.
//
// Conventions the expected routes rely on (stated once, used in every row):
// - AS_OF is the event date. Served waits end before it, unserved waits end after it.
// - Ref grammar: 'cN.tK' is a terms ref on cover cN; 'household.<field>' and 'event.<field>' are direct;
//   'covers.<coverId>.<field>' and 'members.<memberId>.<field>[.<index>]' look the id up first.
// - Eligibility gate: a cover joins a route only if it pays more than 0 for the event: member listed,
//   category not excluded, PED wait (declared condition in the event category) and category wait served
//   by AS_OF, SI left above 0, bill above its deductible.
// - Payout of a cover on the bill: bill, times roomCap / roomRent when proportionalDeduction applies
//   (no stay length in the schema), less copay %, less deductible, capped at SI left.
// - Routes: each eligible cover alone; an ordered pair (first, then balance) when the first leaves an
//   unpaid amount and the second pays more than 0 on it; the balance leg pays what the first did not
//   (SI shortfall or disallowed amount), under its own terms, as the standard multiple-policies clause
//   allows, up to its own payout on the bill; cash only when D2 allows it.
// - Money cost = out-of-pocket + rupees of cumulative bonus lost on every cover claimed
//   (cbOnClaim 'lost' -> its full cumulativeBonusInr). The same compare S9 pins (CB lost vs bill).
// - Hassle cost = number of claims + number of reimbursement claims (a balance leg is a reimbursement).
// - Future cost = rupees of cumulative bonus lost on every cover claimed.
// - Ranking: the household priority axis (null -> money, D1) first, then money cost, then claim the
//   employer group cover first, then fewer claims.
// - Overrides: a cover with `primary: true` (only a govt scheme whose terms make it primary; default false, at most one
//   per row) is an eligibility rule when it is eligible and cashless here: every route starts with it.
//   D4 emergency picks the route (cashless-here cover first, balance on another cover); runnerUp is then
//   the best other route under the normal ranking.
// - Priority reasons: PRIORITY_* is emitted only when the priority axis chose between two or more eligible
//   routes and no override decided; DEFAULT_PRIORITY_MONEY is always emitted when priority is null (D1).
// - Reasons list only the facts that decided the route or the runnerUp, at most 5 per row. Cashless status: the route's
//   first cover gets CASHLESS_HERE (cashless here) or NOT_CASHLESS_HERE (pays by reimbursement) unless a tier-1 reason
//   (GOVT_SCHEME_RULES, EMERGENCY_CASHLESS_FIRST, GROUP_ENDS_SOON, GROUP_FIRST_DAY_ONE) already explains that cover; and,
//   when D4 put another cover first, NOT_CASHLESS_HERE on the cover the normal ranking would have put first. A balance leg
//   is always a reimbursement, so it adds no cashless reason. Checked blind 2026-12-07: an independent derivation matched
//   route and runnerUp on 12/12 rows.
// - Reason order: tier 1 overrides and group facts; tier 2 what each cover can pay (gate failures in cover order, room
//   cap, copay); tier 3 the route's own legs (first-cover cashless, cash comfort, SI_LEFT_LOW, BALANCE_ON_OTHER); tier 4
//   bonus kept on covers not claimed (CB_LOSS_AVOIDED or PROTECT_FAMILY_FLOATER, then FUTURE_HIGH_COST_RISK); tier 5 priority.
// - Term topics (closed list): every terms item carries one `topic`:
//   cashless, membership, ped_wait, category_wait, exclusion, sum_insured, balance, cumulative_bonus, floater, room_cap,
//   group_exit, govt_primary.
// - A reason about a cover cites only that cover's terms whose topic maps to the reason code (code -> topics):
//   CASHLESS_HERE, NOT_CASHLESS_HERE, EMERGENCY_CASHLESS_FIRST -> cashless; MEMBER_NOT_COVERED -> membership;
//   PED_WAIT_NOT_SERVED -> ped_wait; WAIT_NOT_SERVED -> category_wait; EXCLUDED_ON_COVER, EXCLUDED_ALL -> exclusion;
//   SI_EXHAUSTED, SI_LEFT_LOW -> sum_insured; BALANCE_ON_OTHER -> balance, ped_wait, category_wait (a wait clause only
//   when that wait applied to this event); ROOM_CAP_DEDUCTION -> room_cap; CB_LOSS_AVOIDED -> cumulative_bonus;
//   PROTECT_FAMILY_FLOATER -> floater, cumulative_bonus; GROUP_ENDS_SOON -> group_exit; GROUP_FIRST_DAY_ONE ->
//   category_wait, ped_wait; GOVT_SCHEME_RULES -> govt_primary; every other code cites no terms.
// - Future lens: FUTURE_HIGH_COST_RISK uses a high-cost category table (cardiac, cancer, oncology, renal, dialysis,
//   neurology, transplant, joint_replacement). PROVISIONAL, claims-expert review.

export const AS_OF = '2026-12-07';

export const REASON_CODES = Object.freeze([
  'PED_WAIT_NOT_SERVED', 'WAIT_NOT_SERVED', 'EXCLUDED_ALL', 'EXCLUDED_ON_COVER', 'MEMBER_NOT_COVERED',
  'CASHLESS_HERE', 'NOT_CASHLESS_HERE', 'SI_EXHAUSTED', 'SI_LEFT_LOW', 'BALANCE_ON_OTHER', 'ROOM_CAP_DEDUCTION',
  'CB_LOSS_AVOIDED', 'PROTECT_FAMILY_FLOATER', 'GROUP_ENDS_SOON', 'GROUP_FIRST_DAY_ONE', 'PRIORITY_MONEY',
  'PRIORITY_HASSLE', 'PRIORITY_FUTURE', 'DEFAULT_PRIORITY_MONEY', 'UNDER_CASH_COMFORT', 'NO_CASH_COMFORT_ANSWER',
  'EMERGENCY_CASHLESS_FIRST', 'FUTURE_HIGH_COST_RISK', 'GOVT_SCHEME_RULES', 'COPAY_COST',
]);

export const SCENARIOS = Object.freeze([
  // S1: group reimbursement 0 < cash 90000 < retail claim 150000 (CB lost).
  {
    id: 'S1',
    title: 'Affordable bill for the spouse; group pays by reimbursement only; retail bonus kept for the father\'s future cardiac risk',
    household: { priority: 'money', cashComfortInr: 200000, groupExitWithinMonths: null },
    members: [
      { id: 'm1', relation: 'self', age: 55,
        conditions: [{ name: 'inherited high cholesterol', category: 'cardiac', diagnosedYear: 2012, declaredToInsurer: true }] },
      { id: 'm2', relation: 'spouse', age: 52, conditions: [] },
      { id: 'm3', relation: 'son', age: 22,
        conditions: [{ name: 'healed leg fracture', category: 'orthopaedic', diagnosedYear: 2014, declaredToInsurer: true }] },
    ],
    covers: [
      { id: 'c1', kind: 'group', primary: false, insurer: 'Zentiva General', memberIds: ['m1', 'm2', 'm3'],
        sumInsuredInr: 500000, siLeftInr: 400000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2010-04-01', pedWaitMonths: 0, waits: [], exclusions: [], cashlessHere: false, deductibleInr: 0,
        terms: [{ ref: 'c1.t1', topic: 'cashless', text: 'Where treatment is taken at a hospital outside the network of this policy, admissible expenses shall be paid by reimbursement on submission of the claim documents.' }] },
      { id: 'c2', kind: 'retail', primary: false, insurer: 'Morvane Health', memberIds: ['m1', 'm2', 'm3'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 150000, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2015-06-01', pedWaitMonths: 36, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c2.t1', topic: 'cumulative_bonus', text: 'A cumulative bonus is added for each claim-free policy year; if a claim is paid in a policy year, the accrued cumulative bonus is withdrawn at the next renewal.' }] },
    ],
    event: { memberId: 'm2', category: 'dermatology', hospital: 'Hospital H1', billInr: 90000, roomRentInrPerDay: null,
      planned: true, emergency: false },
    expected: {
      route: { kind: 'cover', coverIds: ['c1'] },
      runnerUp: { kind: 'cash', coverIds: [] },
      reasons: [
        { code: 'NOT_CASHLESS_HERE', refs: ['covers.c1.cashlessHere', 'c1.t1'] },
        { code: 'CB_LOSS_AVOIDED', refs: ['c2.t1', 'covers.c2.cumulativeBonusInr'] },
        { code: 'FUTURE_HIGH_COST_RISK', refs: ['members.m1.conditions.0', 'covers.c2.memberIds'] },
        { code: 'PRIORITY_MONEY', refs: ['household.priority'] },
      ],
      askFirst: [],
      showValues: {
        groupPaysInr: 90000, // bill 90000 x (100 - c1 copay 0) / 100 = 90000, within c1 siLeft 400000
        cashCostInr: 90000, // event.billInr 90000 paid in full, nothing claimed
        cbAtRiskInr: 150000, // c2 cumulativeBonusInr 150000, cbOnClaim 'lost'; 150000 > bill 90000, so cash beats a retail claim
      },
    },
  },

  // S2: group-then-retail and retail-alone both cost 0 + CB 25000; tie-break claims group first. Group alone 150000.
  {
    id: 'S2',
    title: 'Bypass surgery for the employee\'s father; group covers parents and is cashless here but has less SI left than the bill',
    household: { priority: 'money', cashComfortInr: 50000, groupExitWithinMonths: null },
    members: [
      { id: 'm1', relation: 'self', age: 34, conditions: [] },
      { id: 'm2', relation: 'father', age: 63,
        conditions: [{ name: 'heart disease', category: 'cardiac', diagnosedYear: 2018, declaredToInsurer: true }] },
    ],
    covers: [
      { id: 'c1', kind: 'group', primary: false, insurer: 'Kestrel Assurance', memberIds: ['m1', 'm2'],
        sumInsuredInr: 500000, siLeftInr: 300000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2022-04-01', pedWaitMonths: 0, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [] },
      { id: 'c2', kind: 'retail', primary: false, insurer: 'Orrin Health', memberIds: ['m2'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 25000, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2019-06-01', pedWaitMonths: 36, waits: [], exclusions: [], cashlessHere: false, deductibleInr: 0,
        terms: [
          { ref: 'c2.t1', topic: 'balance', text: 'Where the insured person holds more than one indemnity policy, a claim may be made under this policy for the amount not paid under another policy, and this policy shall settle it on its own terms.' },
          { ref: 'c2.t2', topic: 'ped_wait', text: 'Expenses related to a pre-existing disease declared in the proposal are covered after 36 months of continuous coverage from the first policy start date.' },
        ] },
    ],
    event: { memberId: 'm2', category: 'cardiac', hospital: 'Hospital H2', billInr: 450000, roomRentInrPerDay: null,
      planned: true, emergency: false },
    expected: {
      route: { kind: 'cover_then_balance', coverIds: ['c1', 'c2'] },
      runnerUp: { kind: 'cover', coverIds: ['c2'] },
      reasons: [
        { code: 'CASHLESS_HERE', refs: ['covers.c1.cashlessHere'] },
        { code: 'SI_LEFT_LOW', refs: ['covers.c1.siLeftInr', 'event.billInr'] },
        { code: 'BALANCE_ON_OTHER', refs: ['c2.t1', 'c2.t2'] },
        { code: 'PRIORITY_MONEY', refs: ['household.priority'] },
      ],
      askFirst: [],
      showValues: {
        groupPaysInr: 300000, // min(bill 450000, c1 siLeft 300000) = 300000, copay 0
        balanceInr: 150000, // bill 450000 - group 300000 = 150000, within c2 siLeft 500000
        outOfPocketInr: 0, // 450000 - 300000 - 150000 = 0
      },
    },
  },

  // S3: no cover pays (mother not on group; retail PED wait runs to 2028-02-01); comfort unknown -> ask first.
  {
    id: 'S3',
    title: 'Mother\'s diabetes admission; parents are not on the group cover and the retail PED wait is not served',
    household: { priority: 'money', cashComfortInr: null, groupExitWithinMonths: null },
    members: [
      { id: 'm1', relation: 'self', age: 33, conditions: [] },
      { id: 'm2', relation: 'mother', age: 58,
        conditions: [{ name: 'diabetes', category: 'endocrine', diagnosedYear: 2023, declaredToInsurer: true }] },
    ],
    covers: [
      { id: 'c1', kind: 'group', primary: false, insurer: 'Zentiva General', memberIds: ['m1'],
        sumInsuredInr: 300000, siLeftInr: 300000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2023-07-01', pedWaitMonths: 0, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c1.t1', topic: 'membership', text: 'Insured persons under this group policy are the employee, the employee\'s spouse and up to two dependent children; parents of the employee are not insured persons.' }] },
      { id: 'c2', kind: 'retail', primary: false, insurer: 'Talvo Insurance', memberIds: ['m2'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 0, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2025-02-01', pedWaitMonths: 36, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c2.t1', topic: 'ped_wait', text: 'Expenses related to a pre-existing disease declared in the proposal are not payable until 36 months of continuous coverage have elapsed from the first policy start date.' }] },
    ],
    event: { memberId: 'm2', category: 'endocrine', hospital: 'Hospital H3', billInr: 80000, roomRentInrPerDay: null,
      planned: true, emergency: false },
    expected: {
      route: { kind: 'ask_first', coverIds: [] },
      runnerUp: null,
      reasons: [
        { code: 'MEMBER_NOT_COVERED', refs: ['c1.t1', 'covers.c1.memberIds'] },
        { code: 'PED_WAIT_NOT_SERVED', refs: ['c2.t1', 'members.m2.conditions.0'] },
        { code: 'NO_CASH_COMFORT_ANSWER', refs: ['household.cashComfortInr'] },
      ],
      askFirst: ['CASH_COMFORT'],
      showValues: {
        waitEndsOn: '2028-02-01', // c2 coverStart 2025-02-01 + pedWaitMonths 36 = 2028-02-01
      },
    },
  },

  // S4: group-then-own-retail 0 + CB 10000 ties own retail alone (tie-break: group first); floater routes cost CB 150000.
  {
    id: 'S4',
    title: 'Under-26 employee with a knee ligament repair: parents\' floater, employer group and own retail',
    household: { priority: 'money', cashComfortInr: 30000, groupExitWithinMonths: null },
    members: [
      { id: 'm1', relation: 'self', age: 24, conditions: [] },
      { id: 'm2', relation: 'father', age: 55, conditions: [] },
      { id: 'm3', relation: 'mother', age: 52, conditions: [] },
    ],
    covers: [
      { id: 'c1', kind: 'retail', primary: false, insurer: 'Talvo Insurance', memberIds: ['m1', 'm2', 'm3'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 150000, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2012-05-01', pedWaitMonths: 36, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c1.t1', topic: 'floater', text: 'The sum insured and cumulative bonus under this floater policy are shared by all insured persons, and a claim by any one insured person withdraws the accrued cumulative bonus for all at the next renewal.' }] },
      { id: 'c2', kind: 'group', primary: false, insurer: 'Kestrel Assurance', memberIds: ['m1'],
        sumInsuredInr: 300000, siLeftInr: 300000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2025-08-01', pedWaitMonths: 0, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [] },
      { id: 'c3', kind: 'retail', primary: false, insurer: 'Morvane Health', memberIds: ['m1'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 10000, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2024-01-01', pedWaitMonths: 36, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c3.t1', topic: 'balance', text: 'Where the insured person holds more than one indemnity policy, a claim may be made under this policy for the amount not paid under another policy, and this policy shall settle it on its own terms.' }] },
    ],
    event: { memberId: 'm1', category: 'orthopaedic', hospital: 'Hospital H4', billInr: 350000, roomRentInrPerDay: null,
      planned: true, emergency: false },
    expected: {
      route: { kind: 'cover_then_balance', coverIds: ['c2', 'c3'] },
      runnerUp: { kind: 'cover', coverIds: ['c3'] },
      reasons: [
        { code: 'CASHLESS_HERE', refs: ['covers.c2.cashlessHere'] },
        { code: 'SI_LEFT_LOW', refs: ['covers.c2.siLeftInr', 'event.billInr'] },
        { code: 'BALANCE_ON_OTHER', refs: ['c3.t1'] },
        { code: 'PROTECT_FAMILY_FLOATER', refs: ['c1.t1', 'covers.c1.memberIds', 'covers.c1.cumulativeBonusInr'] },
        { code: 'PRIORITY_MONEY', refs: ['household.priority'] },
      ],
      askFirst: [],
      showValues: {
        groupPaysInr: 300000, // min(bill 350000, c2 siLeft 300000) = 300000
        balanceInr: 50000, // bill 350000 - group 300000 = 50000, within c3 siLeft 500000
        outOfPocketInr: 0, // 350000 - 300000 - 50000 = 0
        cbKeptInr: 150000, // c1 cumulativeBonusInr 150000 kept because c1 is not claimed; vs c3 CB lost 10000
      },
    },
  },

  // S5: group SI left 0 (spouse used it); retail is the only cover that pays; cash not allowed (bill > comfort).
  {
    id: 'S5',
    title: 'Group floater used up earlier this year by the spouse; employee needs gallbladder surgery',
    household: { priority: null, cashComfortInr: 40000, groupExitWithinMonths: null },
    members: [
      { id: 'm1', relation: 'self', age: 40, conditions: [] },
      { id: 'm2', relation: 'spouse', age: 38, conditions: [] },
    ],
    covers: [
      { id: 'c1', kind: 'group', primary: false, insurer: 'Zentiva General', memberIds: ['m1', 'm2'],
        sumInsuredInr: 300000, siLeftInr: 0, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2021-04-01', pedWaitMonths: 0, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c1.t1', topic: 'sum_insured', text: 'The sum insured is the insurer\'s maximum liability for all claims by all insured persons together during the policy period on a floater basis.' }] },
      { id: 'c2', kind: 'retail', primary: false, insurer: 'Morvane Health', memberIds: ['m1'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 50000, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2020-03-01', pedWaitMonths: 36, waits: [{ category: 'digestive', months: 24 }], exclusions: [],
        cashlessHere: true, deductibleInr: 0,
        terms: [] },
    ],
    event: { memberId: 'm1', category: 'digestive', hospital: 'Hospital H5', billInr: 150000, roomRentInrPerDay: null,
      planned: true, emergency: false },
    expected: {
      route: { kind: 'cover', coverIds: ['c2'] },
      runnerUp: null,
      reasons: [
        { code: 'SI_EXHAUSTED', refs: ['c1.t1', 'covers.c1.siLeftInr'] },
        { code: 'CASHLESS_HERE', refs: ['covers.c2.cashlessHere'] },
        { code: 'DEFAULT_PRIORITY_MONEY', refs: ['household.priority'] },
      ],
      askFirst: [],
      showValues: {
        groupSiLeftInr: 0, // c1 siLeftInr 0 (c1 sumInsuredInr 300000 all used by m2's claim)
        retailPaysInr: 150000, // bill 150000 x (100 - c2 copay 0) / 100 = 150000, within c2 siLeft 500000
      },
    },
  },

  // S6: hassle priority; retail and group are each one cashless claim, retail costs CB 30000 vs group deduction 96000.
  {
    id: 'S6',
    title: 'Planned spine surgery at a premium hospital; group room cap triggers proportional deduction, retail has no room cap',
    household: { priority: 'hassle', cashComfortInr: 100000, groupExitWithinMonths: null },
    members: [
      { id: 'm1', relation: 'self', age: 45, conditions: [] },
      { id: 'm2', relation: 'spouse', age: 43, conditions: [] },
      { id: 'm3', relation: 'son', age: 12, conditions: [] },
    ],
    covers: [
      { id: 'c1', kind: 'group', primary: false, insurer: 'Kestrel Assurance', memberIds: ['m1', 'm2', 'm3'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: 6000, proportionalDeduction: true,
        coverStart: '2019-01-01', pedWaitMonths: 0, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c1.t1', topic: 'room_cap', text: 'Room rent is payable up to Rs 6,000 per day; if a room above this limit is chosen, the associated medical expenses are paid in the same proportion as the room rent limit bears to the room rent charged.' }] },
      { id: 'c2', kind: 'retail', primary: false, insurer: 'Orrin Health', memberIds: ['m1'],
        sumInsuredInr: 1000000, siLeftInr: 1000000, cumulativeBonusInr: 30000, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2018-09-01', pedWaitMonths: 36, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c2.t1', topic: 'room_cap', text: 'Room rent for any room category is payable up to the sum insured, and no proportional deduction applies to other expenses.' }] },
    ],
    event: { memberId: 'm1', category: 'orthopaedic', hospital: 'Hospital H6', billInr: 240000, roomRentInrPerDay: 10000,
      planned: true, emergency: false },
    expected: {
      route: { kind: 'cover', coverIds: ['c2'] },
      runnerUp: { kind: 'cover', coverIds: ['c1'] },
      reasons: [
        { code: 'ROOM_CAP_DEDUCTION', refs: ['c1.t1', 'covers.c1.roomCapInrPerDay', 'event.roomRentInrPerDay', 'event.billInr', 'c2.t1'] },
        { code: 'CASHLESS_HERE', refs: ['covers.c2.cashlessHere'] },
        { code: 'PRIORITY_HASSLE', refs: ['household.priority'] },
      ],
      askFirst: [],
      showValues: {
        roomDeductionInr: 96000, // bill 240000 x (1 - c1 roomCap 6000 / roomRent 10000) = 240000 x 0.4 = 96000
        groupPaysInr: 144000, // bill 240000 - deduction 96000 = 144000
        retailPaysInr: 240000, // c2 has no room cap; bill 240000 within c2 siLeft 1000000
        cbAtRiskInr: 30000, // c2 cumulativeBonusInr 30000, cbOnClaim 'lost'; 30000 < group deduction 96000
      },
    },
  },

  // S7: group costs 0, retail claim costs CB 100000; group ends in 2 months, so use it now.
  {
    id: 'S7',
    title: 'Planned knee replacement two months before leaving the job',
    household: { priority: 'future', cashComfortInr: 50000, groupExitWithinMonths: 2 },
    members: [
      { id: 'm1', relation: 'self', age: 52,
        conditions: [{ name: 'knee arthritis', category: 'joint_replacement', diagnosedYear: 2020, declaredToInsurer: true }] },
      { id: 'm2', relation: 'spouse', age: 50, conditions: [] },
    ],
    covers: [
      { id: 'c1', kind: 'group', primary: false, insurer: 'Zentiva General', memberIds: ['m1', 'm2'],
        sumInsuredInr: 500000, siLeftInr: 400000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2022-08-01', pedWaitMonths: 0, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c1.t1', topic: 'group_exit', text: 'Cover for an employee and the employee\'s dependants ends on the date the employee leaves the service of the policyholder.' }] },
      { id: 'c2', kind: 'retail', primary: false, insurer: 'Talvo Insurance', memberIds: ['m1', 'm2'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 100000, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2021-03-01', pedWaitMonths: 36, waits: [{ category: 'joint_replacement', months: 24 }], exclusions: [],
        cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c2.t1', topic: 'cumulative_bonus', text: 'A cumulative bonus is added for each claim-free policy year; if a claim is paid in a policy year, the accrued cumulative bonus is withdrawn at the next renewal.' }] },
    ],
    event: { memberId: 'm1', category: 'joint_replacement', hospital: 'Hospital H7', billInr: 250000, roomRentInrPerDay: null,
      planned: true, emergency: false },
    expected: {
      route: { kind: 'cover', coverIds: ['c1'] },
      runnerUp: { kind: 'cover', coverIds: ['c2'] },
      reasons: [
        { code: 'GROUP_ENDS_SOON', refs: ['household.groupExitWithinMonths', 'c1.t1'] },
        { code: 'CB_LOSS_AVOIDED', refs: ['c2.t1', 'covers.c2.cumulativeBonusInr'] },
        { code: 'PRIORITY_FUTURE', refs: ['household.priority'] },
      ],
      askFirst: [],
      showValues: {
        groupPaysInr: 250000, // bill 250000 x (100 - c1 copay 0) / 100 = 250000, within c1 siLeft 400000
        cbKeptInr: 100000, // c2 cumulativeBonusInr 100000 kept because c2 is not claimed
      },
    },
  },

  // S8: group pays maternity from day one; retail maternity wait runs to 2027-04-01; cash 80000 is runner-up.
  {
    id: 'S8',
    title: 'Spouse\'s delivery; group covers maternity from day one, retail maternity wait not served',
    household: { priority: 'money', cashComfortInr: 100000, groupExitWithinMonths: null },
    members: [
      { id: 'm1', relation: 'self', age: 31, conditions: [] },
      { id: 'm2', relation: 'spouse', age: 29, conditions: [] },
    ],
    covers: [
      { id: 'c1', kind: 'group', primary: false, insurer: 'Kestrel Assurance', memberIds: ['m1', 'm2'],
        sumInsuredInr: 300000, siLeftInr: 300000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2026-01-01', pedWaitMonths: 0, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c1.t1', topic: 'category_wait', text: 'Maternity expenses of the employee or the employee\'s spouse are covered from the first day of this group policy; no maternity waiting period applies.' }] },
      { id: 'c2', kind: 'retail', primary: false, insurer: 'Orrin Health', memberIds: ['m1', 'm2'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 0, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2025-04-01', pedWaitMonths: 36, waits: [{ category: 'maternity', months: 24 }], exclusions: [],
        cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c2.t1', topic: 'category_wait', text: 'Maternity expenses are covered only after 24 months of continuous coverage of the insured female from the first policy start date.' }] },
    ],
    event: { memberId: 'm2', category: 'maternity', hospital: 'Hospital H8', billInr: 80000, roomRentInrPerDay: null,
      planned: true, emergency: false },
    expected: {
      route: { kind: 'cover', coverIds: ['c1'] },
      runnerUp: { kind: 'cash', coverIds: [] },
      reasons: [
        { code: 'GROUP_FIRST_DAY_ONE', refs: ['c1.t1'] },
        { code: 'WAIT_NOT_SERVED', refs: ['c2.t1', 'covers.c2.waits'] },
        { code: 'PRIORITY_MONEY', refs: ['household.priority'] },
      ],
      askFirst: [],
      showValues: {
        waitEndsOn: '2027-04-01', // c2 coverStart 2025-04-01 + maternity wait 24 months = 2027-04-01
        groupPaysInr: 80000, // bill 80000 x (100 - c1 copay 0) / 100 = 80000, within c1 siLeft 300000
        cashCostInr: 80000, // event.billInr 80000 <= cashComfortInr 100000
      },
    },
  },

  // S9: cash 25000 < retail claim (CB lost 100000); top-up pays nothing below its deductible.
  {
    id: 'S9',
    title: 'Small bill under the cash comfort limit; retail bonus is larger than the bill; top-up deductible not reached',
    household: { priority: 'money', cashComfortInr: 50000, groupExitWithinMonths: null },
    members: [
      { id: 'm1', relation: 'self', age: 36, conditions: [] },
      { id: 'm2', relation: 'spouse', age: 34, conditions: [] },
    ],
    covers: [
      { id: 'c1', kind: 'retail', primary: false, insurer: 'Morvane Health', memberIds: ['m1', 'm2'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 100000, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2018-02-01', pedWaitMonths: 36, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c1.t1', topic: 'cumulative_bonus', text: 'A cumulative bonus is added for each claim-free policy year; if a claim is paid in a policy year, the accrued cumulative bonus is withdrawn at the next renewal.' }] },
      { id: 'c2', kind: 'top_up', primary: false, insurer: 'Talvo Insurance', memberIds: ['m1', 'm2'],
        sumInsuredInr: 1000000, siLeftInr: 1000000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2022-02-01', pedWaitMonths: 36, waits: [], exclusions: [], cashlessHere: false, deductibleInr: 300000,
        terms: [] },
    ],
    event: { memberId: 'm1', category: 'infectious_disease', hospital: 'Hospital H9', billInr: 25000, roomRentInrPerDay: null,
      planned: false, emergency: false },
    expected: {
      route: { kind: 'cash', coverIds: [] },
      runnerUp: { kind: 'cover', coverIds: ['c1'] },
      reasons: [
        { code: 'UNDER_CASH_COMFORT', refs: ['household.cashComfortInr', 'event.billInr'] },
        { code: 'CB_LOSS_AVOIDED', refs: ['c1.t1', 'covers.c1.cumulativeBonusInr'] },
        { code: 'PRIORITY_MONEY', refs: ['household.priority'] },
      ],
      askFirst: [],
      showValues: {
        cashCostInr: 25000, // event.billInr 25000 <= cashComfortInr 50000
        cbAtRiskInr: 100000, // money compare: c1 CB lost 100000 > bill 25000, so cash costs less than a c1 claim
        topUpPaysInr: 0, // max(0, bill 25000 - c2 deductible 300000) = 0
      },
    },
  },

  // S10: excluded on both covers; bill within comfort -> cash.
  {
    id: 'S10',
    title: 'Elective nose reshaping for appearance; excluded on every cover',
    household: { priority: 'hassle', cashComfortInr: 100000, groupExitWithinMonths: null },
    members: [
      { id: 'm1', relation: 'self', age: 29, conditions: [] },
    ],
    covers: [
      { id: 'c1', kind: 'retail', primary: false, insurer: 'Zentiva General', memberIds: ['m1'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 25000, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2021-10-01', pedWaitMonths: 36, waits: [], exclusions: ['cosmetic'], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c1.t1', topic: 'exclusion', text: 'Treatment undertaken to change appearance is not covered, unless it is reconstruction needed after an accident, a burn or cancer treatment.' }] },
      { id: 'c2', kind: 'group', primary: false, insurer: 'Orrin Health', memberIds: ['m1'],
        sumInsuredInr: 300000, siLeftInr: 300000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2024-04-01', pedWaitMonths: 0, waits: [], exclusions: ['cosmetic'], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c2.t1', topic: 'exclusion', text: 'Cosmetic or aesthetic procedures are excluded, except reconstructive surgery that is medically necessary following an injury or illness.' }] },
    ],
    event: { memberId: 'm1', category: 'cosmetic', hospital: 'Hospital H10', billInr: 60000, roomRentInrPerDay: null,
      planned: true, emergency: false },
    expected: {
      route: { kind: 'cash', coverIds: [] },
      runnerUp: null,
      reasons: [
        { code: 'EXCLUDED_ALL', refs: ['c1.t1', 'c2.t1'] },
        { code: 'UNDER_CASH_COMFORT', refs: ['household.cashComfortInr', 'event.billInr'] },
      ],
      askFirst: [],
      showValues: {
        cashCostInr: 60000, // event.billInr 60000, no cover pays; 60000 <= cashComfortInr 100000
      },
    },
  },

  // S11: govt scheme is primary per its terms; balance on group costs 0, balance on retail costs CB 100000.
  {
    id: 'S11',
    title: 'PSU employee\'s planned angioplasty: government scheme, PSU group cover and family retail',
    household: { priority: 'money', cashComfortInr: 100000, groupExitWithinMonths: null },
    members: [
      { id: 'm1', relation: 'self', age: 52, conditions: [] },
      { id: 'm2', relation: 'spouse', age: 49, conditions: [] },
    ],
    covers: [
      { id: 'c1', kind: 'govt', primary: true, insurer: 'Brisk Govt Scheme', memberIds: ['m1', 'm2'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2016-07-01', pedWaitMonths: 0, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c1.t1', topic: 'govt_primary', text: 'Beneficiaries shall first use this Scheme at an empanelled hospital; any other health cover shall pay only the expenses this Scheme does not pay.' }] },
      { id: 'c2', kind: 'group', primary: false, insurer: 'Zentiva General', memberIds: ['m1', 'm2'],
        sumInsuredInr: 400000, siLeftInr: 400000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2016-07-01', pedWaitMonths: 0, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c2.t1', topic: 'balance', text: 'Where the insured person holds more than one health cover, a claim may be made under this policy for the amount not paid under another cover, and this policy shall settle it on its own terms.' }] },
      { id: 'c3', kind: 'retail', primary: false, insurer: 'Morvane Health', memberIds: ['m1', 'm2'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 100000, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2017-01-01', pedWaitMonths: 36, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c3.t1', topic: 'cumulative_bonus', text: 'A cumulative bonus is added for each claim-free policy year; if a claim is paid in a policy year, the accrued cumulative bonus is withdrawn at the next renewal.' }] },
    ],
    event: { memberId: 'm1', category: 'cardiac', hospital: 'Hospital H11', billInr: 700000, roomRentInrPerDay: null,
      planned: true, emergency: false },
    expected: {
      route: { kind: 'cover_then_balance', coverIds: ['c1', 'c2'] },
      runnerUp: { kind: 'cover_then_balance', coverIds: ['c1', 'c3'] },
      reasons: [
        { code: 'GOVT_SCHEME_RULES', refs: ['c1.t1', 'covers.c1.cashlessHere'] },
        { code: 'SI_LEFT_LOW', refs: ['covers.c1.siLeftInr', 'event.billInr'] },
        { code: 'BALANCE_ON_OTHER', refs: ['c2.t1'] },
        { code: 'CB_LOSS_AVOIDED', refs: ['c3.t1', 'covers.c3.cumulativeBonusInr'] },
        { code: 'PRIORITY_MONEY', refs: ['household.priority'] },
      ],
      askFirst: [],
      showValues: {
        govtPaysInr: 500000, // min(bill 700000, c1 siLeft 500000) = 500000
        balanceInr: 200000, // bill 700000 - govt 500000 = 200000, within c2 siLeft 400000
        outOfPocketInr: 0, // 700000 - 500000 - 200000 = 0
        cbKeptInr: 100000, // c3 cumulativeBonusInr 100000 kept because c3 is not claimed
      },
    },
  },

  // S12: emergency -> the cover cashless here (retail) first, balance on group by reimbursement.
  {
    id: 'S12',
    title: 'Emergency heart attack admission; retail is cashless at this hospital, group is not',
    household: { priority: 'money', cashComfortInr: 50000, groupExitWithinMonths: null },
    members: [
      { id: 'm1', relation: 'self', age: 47, conditions: [] },
      { id: 'm2', relation: 'spouse', age: 45, conditions: [] },
    ],
    covers: [
      { id: 'c1', kind: 'retail', primary: false, insurer: 'Talvo Insurance', memberIds: ['m1', 'm2'],
        sumInsuredInr: 300000, siLeftInr: 300000, cumulativeBonusInr: 20000, cbOnClaim: 'lost',
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2020-05-01', pedWaitMonths: 36, waits: [], exclusions: [], cashlessHere: true, deductibleInr: 0,
        terms: [{ ref: 'c1.t1', topic: 'cashless', text: 'Cashless treatment is available at network hospitals on approval of the pre-authorisation request; in an emergency the request may be made within 24 hours of admission.' }] },
      { id: 'c2', kind: 'group', primary: false, insurer: 'Kestrel Assurance', memberIds: ['m1', 'm2'],
        sumInsuredInr: 500000, siLeftInr: 500000, cumulativeBonusInr: 0, cbOnClaim: null,
        copayPct: 0, roomCapInrPerDay: null, proportionalDeduction: false,
        coverStart: '2023-07-01', pedWaitMonths: 0, waits: [], exclusions: [], cashlessHere: false, deductibleInr: 0,
        terms: [{ ref: 'c2.t1', topic: 'balance', text: 'Where the insured person holds more than one indemnity policy, a claim may be made under this policy for the amount not paid under another policy, and this policy shall settle it by reimbursement on its own terms.' }] },
    ],
    event: { memberId: 'm1', category: 'cardiac', hospital: 'Hospital H12', billInr: 400000, roomRentInrPerDay: null,
      planned: false, emergency: true },
    expected: {
      route: { kind: 'cover_then_balance', coverIds: ['c1', 'c2'] },
      runnerUp: { kind: 'cover', coverIds: ['c2'] },
      reasons: [
        { code: 'EMERGENCY_CASHLESS_FIRST', refs: ['event.emergency', 'covers.c1.cashlessHere', 'c1.t1'] },
        { code: 'NOT_CASHLESS_HERE', refs: ['covers.c2.cashlessHere'] },
        { code: 'SI_LEFT_LOW', refs: ['covers.c1.siLeftInr', 'event.billInr'] },
        { code: 'BALANCE_ON_OTHER', refs: ['c2.t1'] },
      ],
      askFirst: [],
      showValues: {
        retailPaysInr: 300000, // min(bill 400000, c1 siLeft 300000) = 300000, cashless
        balanceInr: 100000, // bill 400000 - retail 300000 = 100000, within c2 siLeft 500000, by reimbursement
        outOfPocketInr: 0, // 400000 - 300000 - 100000 = 0
      },
    },
  },
]);
