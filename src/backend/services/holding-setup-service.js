// Holding setup service (chat-quality plan T2.2): serves the 4-5 button setup steps of one holding and applies the owner's answers.
// The step machine (src/features/holding-setup) decides which step is next and what its buttons are; this service only loads the state
// it needs, checks an answer with the machine, writes it through the existing repositories, and records a monotonic revision.
// Why a stored revision: the machine's own revision is a count of recorded facts, and a removed member, a revoked grant or a deleted
// declaration lowers that count, so an old ifMatch could match again. policy_holdings.setup_revision (migration 077) only grows.
// Why a stored answer hash: a double-submit of the same answer must return the current step, not a conflict and not a second write.
// Why the hash is keyed (HMAC under the data key, blindIndex) and not plain sha256: answers are a small closed set (condition chips, relations),
// so a plain digest of a known answer could be guessed offline from a database copy. Member erasure clears the hash (erasure-repository.js).
// Deterministic code only: no model, no provider. The one outside read is the existing confirm-product path of the first step.
// Names and conditions are personal data of the owner's family: they are never logged; events carry ids, the step and an outcome.
// FOR LEGAL REVIEW: the wording of the ready summary below, and the storing of declared conditions of family members, children included.
//
// Listed-condition disagreement (RM2.4, docs/build/evals/RM2.6.md "T3 design"): a person who unticks a condition the schedule lists is
// recording a statement about a family member, not deleting the reading. It is written as ONE member-scoped user_declaration memory fact
// (key listed_condition_disputed, scope 'listed', ids sealed in the value) next to the untouched holding_members listing. The PED rule and
// the chat answer read both and say "depends"; nothing from this fact reaches a model (memory-fact scope-key filters keep it out of every
// fact reader). Erasure is the existing memory-fact erasure (grant revocation, member, document, holding, household).
import { householdLock } from '../database/postgres/locks.js';
import { resolveColumnCrypto } from '../security/column-crypto.js';
import { findCollectionGrant, requireCollectionGrant } from '../repositories/holdings-common.js';
import { pedWaitingFor } from '../../features/insurance-rules/index.js';
import { waitText } from '../../features/insurance-rules/ped-waiting.js';
import { conditionIdsOf, listedItemKey, proposeMatches } from '../../features/policy-members/index.js';
import { DISPUTE_FACT_KEY, DISPUTE_SCOPE_KEY, checkSetupAnswer, describeStep, displayNameCase, encodeDisputes, nextStep, setupRevision, waitDurationText } from '../../features/holding-setup/index.js';
import { CONDITIONS, CONDITION_LABELS, NO_CONDITION_VALUE, OTHER_CONDITIONS_FLAG, RELATION_LABELS, SETUP_CONSENT_PURPOSE, SETUP_CONSENT_REQUEST, SETUP_JOB_STATES, SETUP_RESULT_CODES, SETUP_WORDING } from '../../contracts/holding-setup.js';
import { disputesByMember } from './listed-disputes-join.js';

// Job states of the setup view (RM2.2). Reading = the policy PDF read and the insured members stored; wording = the insurer terms.
// Why the reading state needs the stored member-refresh marker and not only the holding status: collate sets the status to parsed before
// the member refresh runs, so "parsed" alone cannot tell "nobody is on the policy" from "the members are not written yet".
// A holding collated before migration 079 has no marker; it counts as read when it already holds member rows, so it does not wait for ever.
const READ_STATUSES = new Set(['parsed', 'conflicts', 'ready']);
const BEFORE_PRODUCT_STATUSES = new Set(['uploaded', 'insurer_pending']);
const WORDING_FAILED_OUTCOMES = new Set(['unavailable', 'rate_limited', 'unauthorized', 'no_match', 'version_unresolved', 'synthetic_only', 'invalid_response', 'no_usable_facts']);
// Why the fallback list is shown once the read is done, by stored marker. Closed codes for the app, never an error text.
const FALLBACK_REASONS = Object.freeze({ refreshed: 'none_found', failed: 'read_failed', skipped: 'not_read' });
// FOR LEGAL REVIEW: the line a person reads while the policy is being read.
const READING_WAIT_WORDING = Object.freeze({
  queued: 'We are about to read your policy. Your family list will show up here once it is read.',
  running: 'We are reading your policy. Your family list will show up here once it is read.',
});

// Safety net: if the marker write was lost (or cleared by an erasure) the holding would wait for ever. After this long with the status
// already past collate and no marker, the read counts as done and the fallback list is shown.
const MARKER_GRACE_MS = 120 * 1000;

function readingState({ status, markerOutcome, hasMemberRows, updatedAtMs, nowMs }) {
  if (BEFORE_PRODUCT_STATUSES.has(status)) return 'queued';
  if (!READ_STATUSES.has(status)) return 'running';
  if (markerOutcome || hasMemberRows) return 'done';
  return Number.isFinite(updatedAtMs) && nowMs - updatedAtMs > MARKER_GRACE_MS ? 'done' : 'running';
}

function wordingState({ status, referenceOutcome }) {
  if (referenceOutcome === 'attached') return 'done';
  if (referenceOutcome === 'disabled') return 'off';
  if (referenceOutcome && WORDING_FAILED_OUTCOMES.has(referenceOutcome)) return 'failed';
  return BEFORE_PRODUCT_STATUSES.has(status) ? 'queued' : 'running';
}

const MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
// Statuses that carry a value the owner may be shown: a reading not yet verified, the owner's own statement, a reviewed reference.
const USABLE_FACT_STATUSES = new Set(['extracted_unverified', 'user_confirmed', 'reviewed_reference']);
const GRANT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const BODY_KEYS = ['step', 'answers', 'inputKind', 'ifMatch', 'consentGrantId'];

const waitLengthText = wait => waitText(wait) ?? waitDurationText(wait?.days);

// FOR LEGAL REVIEW.
const READY_WORDING = Object.freeze({
  listedInPolicy: 'listed in your policy',
  listedDisputed: 'listed in your policy, you said it does not apply',
  declaredByYou: 'you told us',
  notDeclaredToInsurer: 'not declared to the insurer',
  // `wait` is { days, original? }: the printed unit when the fact kept one, else the day count worded by waitDurationText.
  pedWait: (wait, coveredFrom) => (waitLengthText(wait) ? `waiting period for existing conditions: ${waitLengthText(wait)}, covered from ${coveredFrom}` : `covered from ${coveredFrom}`),
  pedUnknown: 'waiting period cannot be worked out yet',
  pedDepends: wait => (waitLengthText(wait) ? `if the insurer has it on record, waiting period for existing conditions: ${waitLengthText(wait)}` : 'waiting period depends on what the insurer has on record'),
  noConditions: 'no conditions declared',
});

const coded = (code, message, statusCode) => Object.assign(new Error(message), { code, statusCode });
const STEP_FAILURES = Object.freeze({
  [SETUP_RESULT_CODES.stepInvalid]: () => coded(SETUP_RESULT_CODES.stepInvalid, 'That step is not the current step. Reload and try again.', 409),
  [SETUP_RESULT_CODES.answerInvalid]: () => coded(SETUP_RESULT_CODES.answerInvalid, 'That answer is not one of the offered choices.', 400),
  [SETUP_RESULT_CODES.revisionConflict]: () => coded(SETUP_RESULT_CODES.revisionConflict, 'This step changed. Reload and try again.', 409),
});
const answerInvalid = () => STEP_FAILURES[SETUP_RESULT_CODES.answerInvalid]();

// Key order must not change the hash: the same answer sent twice with keys in another order is still the same answer.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
const ANSWER_HASH_LABEL = 'policy_holdings.setup_last_answer_hash';

const formatDay = iso => {
  const [year, month, day] = String(iso).split('-').map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
};

// The fact value comes wrapped differently by tier ({ days } or { value: { days } }); both are read, nothing is guessed.
const unwrapped = fact => (fact?.value && typeof fact.value === 'object' && 'value' in fact.value ? fact.value.value : fact?.value) ?? null;

/**
 * The per-person ready lines: each condition with its source and its PED result. Pure: the policy facts and the day come in as arguments.
 * A listed condition the person disputes keeps its reading but says so, and its PED result is `conflicting` (verdict depends).
 */
export function readySummary({ state, waitingPed, coverStart, today }) {
  const people = [];
  for (const member of state.members.filter(item => item.state === 'confirmed')) {
    const conditions = [];
    for (const declaration of state.declarations.filter(item => item.memberId === member.memberId)) {
      const label = declaration.conditionLabel || CONDITION_LABELS[declaration.conditionId] || declaration.conditionId;
      const insuredSince = typeof member.insuredSince === 'string' ? { date: member.insuredSince, rowId: member.rowId } : null;
      const ped = pedWaitingFor({
        waitingPed, coverStart, insuredSince, today,
        declaration: { declaredToInsurer: declaration.declaredToInsurer, listed: declaration.listed, declarationId: declaration.declarationId, disputedListed: declaration.disputedListed === true },
      });
      const days = ped.values.find(value => value.kind === 'duration_days')?.value ?? null;
      const pedWait = days === null ? null : { days, original: waitingPed?.original };
      const pedText = ped.coveredFrom ? READY_WORDING.pedWait(pedWait, formatDay(ped.coveredFrom))
        : ped.state === 'conflicting' ? READY_WORDING.pedDepends(pedWait)
          : ped.state === 'not_declared' ? READY_WORDING.notDeclaredToInsurer : READY_WORDING.pedUnknown;
      const source = declaration.listed ? (declaration.disputedListed === true ? READY_WORDING.listedDisputed : READY_WORDING.listedInPolicy) : READY_WORDING.declaredByYou;
      conditions.push({
        conditionId: declaration.conditionId, label, listedInPolicy: declaration.listed, declaredToInsurer: declaration.declaredToInsurer,
        ped: { ruleResultId: ped.ruleResultId, state: ped.state, verdict: ped.verdict, coveredFrom: ped.coveredFrom, waitingDays: days, inputs: ped.inputs },
        line: `${label} - ${source} - ${pedText}`,
      });
    }
    const relation = RELATION_LABELS[member.relationToOwner] ?? RELATION_LABELS.other;
    const heading = `${relation} (${member.displayName})`;
    people.push({
      rowId: member.rowId, memberId: member.memberId, displayName: member.displayName, relationToOwner: member.relationToOwner, conditions,
      line: conditions.length > 0 ? conditions.map(condition => `${heading} - ${condition.line}`).join('; ') : `${heading} - ${READY_WORDING.noConditions}`,
    });
  }
  return people;
}

export function createHoldingSetupService({
  database, policyHoldings, memberRepository, declarations, households, app, consents, memoryFacts, readPolicyFacts, columnCrypto = null, env = process.env,
  clock = () => new Date(), onEvent = () => {},
}) {
  for (const [name, dependency] of Object.entries({ database, policyHoldings, memberRepository, declarations, households, app, consents, memoryFacts, readPolicyFacts })) {
    if (!dependency) throw new TypeError(`${name} is required.`);
  }
  const crypto = columnCrypto ?? resolveColumnCrypto();
  const hashAnswer = ({ step, ifMatch, answers, inputKind }) => crypto.blindIndex(ANSWER_HASH_LABEL, canonical({ step, ifMatch, answers, inputKind }));
  const emit = event => { try { onEvent(event); } catch { /* observability never breaks setup */ } };

  // The acting adult's own active profile_intake grant, or null. Why one lookup for the view flag and for the writes: the screen
  // shows the consent card exactly when a write would be refused.
  async function ownGrantId({ householdId, adultId }) {
    // The lookup runs in SQL (newest matching grant) so a long consent history cannot hide the grant, and it matches the scope the
    // setup consent card asks for, so a grant of another category or action never counts.
    return findCollectionGrant(database, { householdId, purpose: SETUP_CONSENT_PURPOSE, subjectAdultId: adultId, scope: SETUP_CONSENT_REQUEST.scopes[0], now: clock().toISOString() });
  }

  // A consentGrantId in the body is accepted for older clients but never used: a grant named by the client could be another adult's.
  // The write always runs under the acting adult's own grant, and requireCollectionGrant re-checks it (subject, purpose, scope, revoked, expiry) at write time.
  async function currentGrantId({ householdId, adultId, named }) {
    if (named !== undefined && named !== null && (typeof named !== 'string' || !GRANT_ID.test(named))) throw answerInvalid();
    return ownGrantId({ householdId, adultId });
  }

  async function consentFor({ householdId, adultId }) {
    const needed = (await ownGrantId({ householdId, adultId })) === null;
    return { needed, purpose: SETUP_CONSENT_PURPOSE, grantRequest: needed ? structuredClone(SETUP_CONSENT_REQUEST) : null };
  }

  // The route read the holding before this request's writes; the first step links the profile, so the link is read again where it matters.
  async function withCurrentProfile(holding) {
    const row = await database.one('SELECT policy_profile_id FROM policy_holdings WHERE id = ? AND household_id = ?', [holding.id, holding.householdId]);
    return { ...holding, policyProfileId: row?.policy_profile_id ?? null };
  }

  // Everything the machine and the ready summary need, read fresh for the acting owner. Sealed values are opened by the repositories only.
  async function loadState({ holding, principal }) {
    const { householdId } = holding;
    const adultId = principal.adultId;
    const { members: rows } = await memberRepository.list({ householdId, adultId, holdingId: holding.id });
    const { members: householdMembers } = await app.listMembers(principal, householdId);
    const nameOfMember = new Map(householdMembers.map(member => [member.id, member.displayName]));
    const { declarations: stored } = await declarations.list({ householdId, adultId });
    const own = stored.filter(declaration => declaration.holdingId === holding.id && declaration.kind === 'pre_existing_disease');
    // The person's disagreements with the schedule listing. Only the fixed 'listed' scope counts; any other row of the key is not read.
    const { facts: disputeFacts } = await memoryFacts.listCurrent({ householdId, adultId, holdingId: holding.id, factKeys: [DISPUTE_FACT_KEY], tier: 'user_declaration' });
    const disputes = disputesByMember(disputeFacts.filter(fact => fact.scopeKey === DISPUTE_SCOPE_KEY), { holdingId: holding.id });

    const members = rows.map(row => ({
      rowId: row.id,
      memberId: row.memberId,
      displayName: displayNameCase((row.memberId && nameOfMember.get(row.memberId)) || row.printedName || ''),
      relationToOwner: row.relationToOwner,
      relationPrinted: row.relationPrinted,
      documentId: row.documentId,
      page: row.page,
      state: row.state,
      conditionsAnsweredAt: row.conditionsAnsweredAt,
      insurerCheckAnsweredAt: row.insurerCheckAnsweredAt,
      insuredSince: row.insuredSince,
      listedConditions: row.listedConditions,
      listedDetails: row.listedConditions?.details ?? [],
      revision: row.revision,
      ageBand: row.ageBand ?? null,
    }));

    const machineDeclarations = [];
    for (const member of members.filter(item => item.state === 'confirmed' && item.memberId)) {
      const listedIds = new Set(member.listedConditions?.ids ?? []);
      const listedRaw = member.listedConditions?.raw ?? [];
      const disputedKeys = disputes.get(member.memberId)?.ids;
      // A listed condition is a document reading, never the person's statement, so it has no declared_to_insurer of its own.
      // Each printed item is one chip: a known condition by its id (one chip however many items name it), an unknown one by
      // `other:<printed words>` with the printed words as its label (#504). A bare 'other' dispute stored before that still covers them all.
      const listedChips = new Map();
      for (const item of listedRaw) {
        for (const conditionId of conditionIdsOf(item)) {
          const key = conditionId === 'other' ? listedItemKey(item) : conditionId;
          if (!listedChips.has(key)) listedChips.set(key, { conditionId, key, ...(conditionId === 'other' ? { conditionLabel: item } : {}) });
        }
      }
      // An id the stored listing holds without a printed item (a legacy row) keeps the old single chip.
      for (const conditionId of listedIds) {
        if (![...listedChips.values()].some(chip => chip.conditionId === conditionId)) {
          listedChips.set(conditionId, { conditionId, key: conditionId, ...(conditionId === 'other' && listedRaw.length === 1 ? { conditionLabel: listedRaw[0] } : {}) });
        }
      }
      for (const chip of listedChips.values()) {
        machineDeclarations.push({
          memberId: member.memberId, ...chip, listed: true, declaredToInsurer: null, declarationId: `listed:${member.rowId}:${chip.key}`,
          disputedListed: disputedKeys?.has(chip.key) === true || (chip.conditionId === 'other' && disputedKeys?.has('other') === true),
        });
      }
      for (const declaration of own.filter(item => item.memberId === member.memberId)) {
        const known = CONDITIONS.includes(declaration.label);
        if (known && listedIds.has(declaration.label)) continue;
        machineDeclarations.push({
          memberId: member.memberId, conditionId: known ? declaration.label : 'other', ...(known ? {} : { conditionLabel: declaration.label }),
          listed: false, declaredToInsurer: declaration.declaredToInsurer, declarationId: declaration.id, storedDeclarationId: declaration.id,
        });
      }
    }
    return {
      profileConfirmed: Boolean(holding.policyProfileId), members, declarations: machineDeclarations, own, householdMembers, disputes,
      // Step 5 exists only when the flag is exactly "true" (FOR LEGAL REVIEW, roadmap risk K).
      otherConditionsEnabled: env[OTHER_CONDITIONS_FLAG] === 'true',
    };
  }

  async function pedFacts(holding) {
    try {
      const { facts } = await readPolicyFacts({ holding });
      const waiting = facts.find(fact => fact.factKey === 'waiting_ped');
      const start = facts.find(fact => fact.factKey === 'start_date');
      const period = facts.find(fact => fact.factKey === 'policy_period');
      // A conflicting or unknown fact is not a value: using its number would print a "covered from" date nobody established.
      const usable = fact => (fact && USABLE_FACT_STATUSES.has(fact.status) ? fact : null);
      const usableWaiting = usable(waiting);
      const usableStart = usable(start);
      const usablePeriod = usable(period);
      const days = unwrapped(usableWaiting)?.days;
      const startIso = unwrapped(usableStart)?.iso ?? unwrapped(usablePeriod)?.startIso ?? null;
      const startFact = unwrapped(usableStart)?.iso ? usableStart : usablePeriod;
      return {
        waitingPed: Number.isInteger(days) ? { days, ...(Array.isArray(unwrapped(usableWaiting)?.original) ? { original: unwrapped(usableWaiting).original } : {}), factId: usableWaiting.sourceIds?.[0] ?? 'waiting_ped', status: usableWaiting.status } : null,
        coverStart: startIso && startFact ? { date: startIso, factId: startFact.sourceIds?.[0] ?? 'start_date', status: startFact.status } : null,
      };
    } catch {
      // Missing or unreadable facts leave the PED result unknown; setup itself must not fail on them.
      return { waitingPed: null, coverStart: null };
    }
  }

  async function readySummaryFor({ holding, state }) {
    const { waitingPed, coverStart } = await pedFacts(holding);
    return readySummary({ state, waitingPed, coverStart, today: clock().toISOString().slice(0, 10) });
  }

  // The candidate the policy step shows: public registry fields only (names, the product UIN for the user to check against the document,
  // and the insurer slug for the logo); nothing from the sealed profile. Without `products` (or when detection fails)
  // the step shows no candidate and a confirmation cannot match one.
  async function shownCandidate({ holding, principal, products }) {
    if (!products) return [];
    try {
      const document = await products.loadDocument();
      const { candidates } = await products.holdingProducts.candidates({ holding, document, adultUserId: principal.adultId, withCardFields: true });
      const best = bestCandidate(candidates);
      return best ? [{ candidateId: best.candidateId, insurerName: best.insurerName, productName: best.productName, uin: best.uin, insurerSlug: best.insurerSlug }] : [];
    } catch {
      return [];
    }
  }

  // Read fresh from the row (the route's holding may be older than this request's writes). Ids and closed codes only.
  async function readJobs({ holding, state }) {
    const row = await database.one('SELECT status, reference_outcome, members_refresh_outcome, updated_at FROM policy_holdings WHERE id = ? AND household_id = ?', [holding.id, holding.householdId]);
    const status = row?.status ?? holding.status;
    const markerOutcome = row?.members_refresh_outcome ?? null;
    const reading = readingState({ status, markerOutcome, hasMemberRows: state.members.length > 0, updatedAtMs: Date.parse(row?.updated_at), nowMs: clock().getTime() });
    const wording = wordingState({ status, referenceOutcome: row?.reference_outcome ?? null });
    if (!SETUP_JOB_STATES.includes(reading) || !SETUP_JOB_STATES.includes(wording)) throw new Error('Setup job state is outside the closed set.');
    // A read that finished without a marker (net above) is shown like a skipped one: the household list, reason not_read.
    return { jobs: { reading, wording }, markerOutcome: markerOutcome ?? (reading === 'done' ? 'skipped' : null) };
  }

  async function buildView({ holding, principal, revision, products = null }) {
    const state = await loadState({ holding, principal });
    const { jobs, markerOutcome } = await readJobs({ holding, state });
    const described = describeStep(state);
    const consent = await consentFor({ householdId: holding.householdId, adultId: principal.adultId });
    // The member list is never shown before the policy is read: no names, no buttons, only the state and one line to wait on.
    if (described.step === 'confirm_people' && jobs.reading !== 'done') {
      const { version, step, legalReview } = described;
      return { version, step, revision, legalReview, jobs, reading: jobs.reading, prompt: READING_WAIT_WORDING[jobs.reading] ?? READING_WAIT_WORDING.running, items: [], members: [], holdingId: holding.id, consent };
    }
    const view = { ...described, revision, jobs, holdingId: holding.id, consent };
    if (view.step === 'confirm_policy') view.items = await shownCandidate({ holding, principal, products });
    // Once the read is done, the household list is only a fallback for a schedule that listed nobody, a failed read or a skipped one.
    if (view.step === 'confirm_people' && state.members.length === 0 && markerOutcome) {
      view.householdMembers = state.householdMembers.map(member => ({ memberId: member.id, displayName: displayNameCase(member.displayName) }));
      view.householdMembersReason = FALLBACK_REASONS[markerOutcome];
    }
    view.members = state.members.filter(member => member.state === 'confirmed').map(member => ({
      rowId: member.rowId, memberId: member.memberId, displayName: member.displayName, relationToOwner: member.relationToOwner,
    }));
    if (view.step === 'ready') {
      const people = await readySummaryFor({ holding, state });
      // Each person's line can open their conditions again (POST .../setup/reopen with this rowId).
      view.summary = { ...view.summary, people: people.map(person => ({ ...person, reviewLabel: SETUP_WORDING.ready.reviewLabel })), detailLines: people.map(person => person.line) };
    }
    return view;
  }

  // Household member of the owner (the signed-in adult's own row), the target of "Is this you? Yes".
  const ownerMemberOf = householdMembers => householdMembers.find(member => member.isYou) ?? null;

  async function createDependent({ principal, householdId, name, relationToOwner }) {
    const created = await app.addMember(principal, householdId, { memberKind: 'dependent', displayName: name, relationship: relationToOwner });
    return created.id;
  }

  async function applyPeople({ holding, principal, grantId, state, answers }) {
    const { householdId } = holding;
    const adultId = principal.adultId;
    // Naming who is covered is the owner's statement about family members, so it needs the same grant as declaring conditions.
    // Rows are written one by one by repositories that do not check it, so it is checked once here, before the first write.
    await requireCollectionGrant(database, { householdId, grantId, purpose: SETUP_CONSENT_PURPOSE, subjectAdultId: adultId, scope: SETUP_CONSENT_REQUEST.scopes[0], now: clock().toISOString() });
    const owner = ownerMemberOf(state.householdMembers);
    const confirmed = answers.members.filter(entry => entry.action === 'confirm');
    // Printed relations are relative to the proposer, so they help matching only when the printed Self row was answered "Me".
    const ownerIsProposer = confirmed.some(entry => entry.relationToOwner === 'self' && state.members.find(row => row.rowId === entry.rowId)?.relationPrinted === 'self');
    const linked = new Set(state.members.filter(row => row.state === 'confirmed' && row.memberId).map(row => row.memberId));
    const pool = state.householdMembers.filter(member => !linked.has(member.id) && member.id !== owner?.id)
      .map(member => ({ memberId: member.id, householdId, name: member.displayName, relationship: member.relationship }));
    // A corrected name is matched by name like any printed name, so "fix the name" onto an existing household member links that member
    // instead of creating a duplicate dependent. The printed relation belongs to the printed spelling, so it is not used with a fixed name.
    const printed = confirmed.filter(entry => entry.relationToOwner !== 'self').map(entry => {
      const row = state.members.find(item => item.rowId === entry.rowId);
      return entry.nameFix === undefined
        ? { rowKey: entry.rowId, printedName: row.displayName, relationPrinted: row.relationPrinted }
        : { rowKey: entry.rowId, printedName: entry.nameFix, relationPrinted: null };
    });
    const matches = new Map(proposeMatches({ printed, household: pool, ownerIsProposer, householdId }).map(match => [match.rowKey, match.memberId]));
    const taken = new Set();

    for (const entry of answers.members) {
      if (entry.action === 'not_on_policy') {
        await memberRepository.confirm({ householdId, adultId, holdingId: holding.id, rowId: entry.rowId, state: 'not_on_policy' });
        continue;
      }
      const row = state.members.find(item => item.rowId === entry.rowId);
      let memberId = null;
      if (entry.relationToOwner === 'self' && owner && !linked.has(owner.id) && !taken.has(owner.id)) memberId = owner.id;
      else if (entry.relationToOwner !== 'self') memberId = matches.get(entry.rowId) ?? null;
      if (memberId && taken.has(memberId)) memberId = null;
      if (!memberId) memberId = await createDependent({ principal, householdId, name: entry.nameFix ?? row.displayName, relationToOwner: entry.relationToOwner });
      taken.add(memberId);
      await memberRepository.confirm({ householdId, adultId, holdingId: holding.id, rowId: entry.rowId, memberId, relationToOwner: entry.relationToOwner, state: 'confirmed' });
    }

    for (const person of answers.added) {
      const existing = pool.filter(member => !taken.has(member.memberId));
      const [match] = proposeMatches({ printed: [{ rowKey: 'added', printedName: person.name, relationPrinted: null }], household: existing, ownerIsProposer: false, householdId });
      let memberId = person.relationToOwner === 'self' && owner && !linked.has(owner.id) && !taken.has(owner.id) ? owner.id : match?.memberId ?? null;
      if (!memberId) memberId = await createDependent({ principal, householdId, name: person.name, relationToOwner: person.relationToOwner });
      taken.add(memberId);
      await memberRepository.addOwnerAdded({ householdId, adultId, holdingId: holding.id, memberId, relationToOwner: person.relationToOwner, consentGrantId: grantId });
    }
  }

  // A declaration is written once per person and label: a repeated tap, or a condition already declared in another step, is not a second row.
  async function declareOnce({ holding, adultId, grantId, state, memberId, label, declaredToInsurer }) {
    if (state.own.some(declaration => declaration.memberId === memberId && declaration.label === label)) return;
    await declarations.create({
      householdId: holding.householdId, adultId, memberId, kind: 'pre_existing_disease', label, holdingId: holding.id, declaredToInsurer, consentGrantId: grantId,
    });
  }

  // Step 4. A kept listed chip stays the schedule's reading (machine declaration, listed: true, no row written). An unticked one is the person's
  // disagreement: one dispute fact, the reading untouched. `added` chips are the person's statement about what they told the insurer.
  async function applyDeclared({ holding, principal, grantId, state, answers }) {
    const { householdId } = holding;
    const adultId = principal.adultId;
    // Checked once before the first write: the repositories below do not check the grant's scope.
    await requireCollectionGrant(database, { householdId, grantId, purpose: SETUP_CONSENT_PURPOSE, subjectAdultId: adultId, scope: SETUP_CONSENT_REQUEST.scopes[0], now: clock().toISOString() });
    for (const entry of answers.members) {
      const row = state.members.find(item => item.rowId === entry.rowId);
      for (const conditionId of entry.added) {
        if (conditionId === NO_CONDITION_VALUE) continue;
        await declareOnce({ holding, adultId, grantId, state, memberId: row.memberId, label: conditionId === 'other' ? entry.otherLabel : conditionId, declaredToInsurer: entry.notSure ? null : true });
      }
      const listedKeys = state.declarations.filter(declaration => declaration.memberId === row.memberId && declaration.listed === true).map(declaration => declaration.key);
      const dropped = listedKeys.filter(key => !entry.keptListed.includes(key));
      const hadDispute = (state.disputes.get(row.memberId)?.ids.size ?? 0) > 0;
      // Only a row with its own listing and document can carry a dispute; an owner-added row has neither and never writes one.
      if (row.documentId && (dropped.length > 0 || hadDispute)) {
        // insertFact checks the person, the grant and the holding but not the guardian rules; the same check as a declaration write runs first.
        await declarations.assertMemberWritable({ householdId, adultId, memberId: row.memberId, kind: 'pre_existing_disease' });
        await memoryFacts.insertFact({
          householdId, adultId, holdingId: holding.id, memberId: row.memberId, memberScope: row.relationToOwner === 'self' ? 'policyholder' : 'dependent',
          factKey: DISPUTE_FACT_KEY, scopeKey: DISPUTE_SCOPE_KEY, tier: 'user_declaration', status: 'user_confirmed', value: encodeDisputes(dropped),
          consentGrantId: grantId, captureMethod: 'box_confirm', provenance: { sourceDocumentId: row.documentId },
        });
      }
      await memberRepository.markSetupAnswered({ householdId, adultId, holdingId: holding.id, rowId: row.rowId, step: 'conditions' });
    }
  }

  // Step 5 (flagged): conditions the person has but did not tell the insurer. Nothing here is sent to a model; the rule reads declared_to_insurer = false.
  async function applyOther({ holding, principal, grantId, state, answers }) {
    const { householdId } = holding;
    const adultId = principal.adultId;
    // Checked once before the first write: the repositories below do not check the grant's scope.
    await requireCollectionGrant(database, { householdId, grantId, purpose: SETUP_CONSENT_PURPOSE, subjectAdultId: adultId, scope: SETUP_CONSENT_REQUEST.scopes[0], now: clock().toISOString() });
    const answered = answers.choice === 'save' ? answers.members.map(entry => entry.rowId) : state.members.filter(row => row.state === 'confirmed' && !row.insurerCheckAnsweredAt).map(row => row.rowId);
    for (const entry of answers.members) {
      const row = state.members.find(item => item.rowId === entry.rowId);
      const listedIds = new Set(row.listedConditions?.ids ?? []);
      for (const conditionId of entry.conditions) {
        if (listedIds.has(conditionId)) continue;
        await declareOnce({ holding, adultId, grantId, state, memberId: row.memberId, label: conditionId === 'other' ? entry.otherLabel : conditionId, declaredToInsurer: false });
      }
    }
    for (const rowId of answered) await memberRepository.markSetupAnswered({ householdId, adultId, holdingId: holding.id, rowId, step: 'insurer_check' });
  }

  // The first step reuses the existing confirm-product path with the best-ranked candidate; the owner confirmed it on screen.
  // The owner confirms what the screen showed: the candidate they were shown must still be the best one now, else the screen is stale.
  const bestCandidate = candidates => [...candidates].sort((a, b) => a.rank - b.rank)[0];

  async function applyPolicy({ holding, principal, products, candidateId }) {
    const document = await products.loadDocument();
    const { candidates, profileVersion } = await products.holdingProducts.candidates({ holding, document, adultUserId: principal.adultId });
    const best = bestCandidate(candidates);
    if (!best) throw coded(SETUP_RESULT_CODES.stepInvalid, 'We could not identify this policy yet. Try again shortly.', 409);
    if (typeof candidateId !== 'string' || candidateId !== best.candidateId) throw STEP_FAILURES[SETUP_RESULT_CODES.revisionConflict]();
    await products.holdingProducts.confirmProduct({
      holding, document, adultUserId: principal.adultId, body: { candidateId: best.candidateId, expectedVersion: profileVersion },
      idempotencyKey: `setup-${holding.id}-${profileVersion}`,
    });
  }

  return Object.freeze({
    /**
     * The confirmed people of one holding with their conditions and PED results, at any step (the cover profile reads it). Read only:
     * the same loader and summary as the ready step, so nothing is copied. The caller has proved ownership.
     */
    async peopleFor({ holding, principal }) {
      const state = await loadState({ holding: await withCurrentProfile(holding), principal });
      return readySummaryFor({ holding, state });
    },

    /** The step the owner is on, with its buttons. Same state in, same step out, so a returning owner resumes where they stopped. */
    async view({ holding, principal, products = null }) {
      const setup = await policyHoldings.getSetup({ householdId: holding.householdId, holdingId: holding.id });
      return buildView({ holding: await withCurrentProfile(holding), principal, revision: setup?.revision ?? 0, products });
    },

    /**
     * Opens the declared-conditions step again for one person who already answered it, so the owner can review, edit and add (#504).
     * `body` is { rowId, ifMatch } and nothing else. It collects nothing, so it needs no consent grant; it records a new setup revision so a
     * stale screen cannot answer against the reopened step. Resolves the view of the step that follows (declared_conditions).
     */
    async reopen({ holding, principal, body }) {
      if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['rowId', 'ifMatch'].includes(key))) throw answerInvalid();
      if (!Number.isInteger(body.ifMatch) || typeof body.rowId !== 'string' || body.rowId === '' || body.rowId.length > 200) throw answerInvalid();
      const { householdId } = holding;
      const adultId = principal.adultId;
      const answerHash = hashAnswer({ step: 'reopen', ifMatch: body.ifMatch, answers: { rowId: body.rowId }, inputKind: 'tap' });
      return database.transaction(async () => {
        const setup = await policyHoldings.getSetup({ householdId, holdingId: holding.id, lock: true });
        if (!setup) throw coded('HOLDING_NOT_FOUND', 'The holding was not found.', 404);
        const fresh = await withCurrentProfile(holding);
        // Replay: the same reopen for the revision it was accepted at returns the current step and writes nothing.
        if (setup.lastAnswerHash === answerHash && body.ifMatch === setup.revision - 1) return buildView({ holding: fresh, principal, revision: setup.revision });
        if (body.ifMatch !== setup.revision) throw STEP_FAILURES[SETUP_RESULT_CODES.revisionConflict]();
        const state = await loadState({ holding: fresh, principal });
        const row = state.members.find(item => item.rowId === body.rowId);
        // A row of another holding or household is not in this holding's list, so it answers the same 404 as an unknown row.
        if (!row) throw coded('MEMBER_NOT_FOUND', 'Member not found.', 404);
        if (row.state !== 'confirmed' || !row.conditionsAnsweredAt) {
          emit({ event: 'holding_setup.rejected', step: 'reopen', code: SETUP_RESULT_CODES.stepInvalid });
          throw STEP_FAILURES[SETUP_RESULT_CODES.stepInvalid]();
        }
        await memberRepository.reopenConditions({ householdId, adultId, holdingId: holding.id, rowId: row.rowId });
        const revision = await policyHoldings.recordSetupAnswer({ householdId, holdingId: holding.id, answerHash });
        emit({ event: 'holding_setup.reopened', step: 'declared_conditions', outcome: 'accepted' });
        return buildView({ holding: fresh, principal, revision });
      }, { locks: [householdLock(householdId)] });
    },

    /**
     * Applies one answer. `body` is { step, answers, inputKind, ifMatch, consentGrantId? } and nothing else. `products` is
     * { holdingProducts, loadDocument }, used only by the first step. Resolves the view of the step that follows.
     */
    async answer({ holding, principal, body, products }) {
      if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !BODY_KEYS.includes(key))) throw answerInvalid();
      if (!Number.isInteger(body.ifMatch)) throw answerInvalid();
      const { householdId } = holding;
      const adultId = principal.adultId;
      const answerHash = hashAnswer(body);

      // The first step talks to the registry, so it runs outside the household-locked transaction (no lock held across a network call).
      // If the revision write below then loses a race, the profile is confirmed and the owner reloads onto the next step.
      if (body.step === 'confirm_policy') {
        const early = await policyHoldings.getSetup({ householdId, holdingId: holding.id });
        if (early && body.ifMatch === early.revision - 1 && early.lastAnswerHash === answerHash) return buildView({ holding, principal, revision: early.revision });
        if (early && body.ifMatch !== early.revision) throw STEP_FAILURES[SETUP_RESULT_CODES.revisionConflict]();
        const preState = await loadState({ holding, principal });
        const preCheck = checkSetupAnswer(preState, { ...body, ifMatch: setupRevision(preState) });
        if (!preCheck.ok) throw STEP_FAILURES[preCheck.code]();
        if (preCheck.answers.choice === 'confirm') await applyPolicy({ holding, principal, products, candidateId: preCheck.answers.candidateId });
      }

      return database.transaction(async () => {
        const setup = await policyHoldings.getSetup({ householdId, holdingId: holding.id, lock: true });
        if (!setup) throw coded('HOLDING_NOT_FOUND', 'The holding was not found.', 404);
        const fresh = await withCurrentProfile(holding);
        // Replay: the same answer for the revision it was accepted at returns the current step and writes nothing.
        if (setup.lastAnswerHash === answerHash && body.ifMatch === setup.revision - 1) return buildView({ holding: fresh, principal, revision: setup.revision });
        if (body.ifMatch !== setup.revision) throw STEP_FAILURES[SETUP_RESULT_CODES.revisionConflict]();

        const state = await loadState({ holding: fresh, principal });
        // The first step was checked before its confirmation ran; the confirmation itself moves the machine past it.
        const checked = body.step === 'confirm_policy' ? { ok: true, step: 'confirm_policy' } : checkSetupAnswer(state, { ...body, ifMatch: setupRevision(state) });
        // The people step is not open while the policy is being read, whatever the client sends. Nothing is written.
        if (checked.ok && checked.step === 'confirm_people' && (await readJobs({ holding: fresh, state })).jobs.reading !== 'done') {
          emit({ event: 'holding_setup.rejected', step: 'confirm_people', code: SETUP_RESULT_CODES.stepInvalid });
          throw STEP_FAILURES[SETUP_RESULT_CODES.stepInvalid]();
        }
        if (!checked.ok) {
          emit({ event: 'holding_setup.rejected', step: typeof body.step === 'string' ? body.step.slice(0, 40) : null, code: checked.code });
          throw STEP_FAILURES[checked.code]();
        }
        if (checked.step !== 'confirm_policy') {
          const grantId = await currentGrantId({ householdId, adultId, named: body.consentGrantId });
          const apply = { confirm_people: applyPeople, declared_conditions: applyDeclared, other_conditions: applyOther }[checked.step];
          await apply({ holding: fresh, principal, grantId, state, answers: checked.answers });
        }
        const revision = await policyHoldings.recordSetupAnswer({ householdId, holdingId: holding.id, answerHash });
        emit({ event: 'holding_setup.answered', step: checked.step, outcome: 'accepted', next: nextStep(await loadState({ holding: fresh, principal })) });
        return buildView({ holding: fresh, principal, revision });
      }, { locks: [householdLock(householdId)] });
    },
  });
}
