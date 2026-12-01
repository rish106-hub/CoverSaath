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
import { householdLock } from '../database/postgres/locks.js';
import { resolveColumnCrypto } from '../security/column-crypto.js';
import { requireGrant } from '../repositories/holdings-common.js';
import { pedWaitingFor } from '../../features/insurance-rules/index.js';
import { proposeMatches } from '../../features/policy-members/index.js';
import { checkSetupAnswer, describeStep, nextStep, setupRevision } from '../../features/holding-setup/index.js';
import { CONDITIONS, CONDITION_LABELS, NO_CONDITION_VALUE, RELATION_LABELS, SETUP_CONSENT_PURPOSE, SETUP_CONSENT_REQUEST, SETUP_JOB_STATES, SETUP_RESULT_CODES } from '../../contracts/holding-setup.js';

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

const CHECK_ANSWER_TO_FLAG = Object.freeze({ yes: true, no: false, unsure: null });
const MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
// Statuses that carry a value the owner may be shown: a reading not yet verified, the owner's own statement, a reviewed reference.
const USABLE_FACT_STATUSES = new Set(['extracted_unverified', 'user_confirmed', 'reviewed_reference']);
const GRANT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const BODY_KEYS = ['step', 'answers', 'inputKind', 'ifMatch', 'consentGrantId'];

// FOR LEGAL REVIEW.
const READY_WORDING = Object.freeze({
  listedInPolicy: 'listed in your policy',
  declaredByYou: 'you told us',
  notDeclaredToInsurer: 'not declared to the insurer',
  pedWait: (days, coveredFrom) => `PED wait ${days} days, covered from ${coveredFrom}`,
  pedUnknown: 'waiting period cannot be worked out yet',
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

export function createHoldingSetupService({
  database, policyHoldings, memberRepository, declarations, households, app, consents, readPolicyFacts, columnCrypto = null, clock = () => new Date(), onEvent = () => {},
}) {
  for (const [name, dependency] of Object.entries({ database, policyHoldings, memberRepository, declarations, households, app, consents, readPolicyFacts })) {
    if (!dependency) throw new TypeError(`${name} is required.`);
  }
  const crypto = columnCrypto ?? resolveColumnCrypto();
  const hashAnswer = ({ step, ifMatch, answers, inputKind }) => crypto.blindIndex(ANSWER_HASH_LABEL, canonical({ step, ifMatch, answers, inputKind }));
  const emit = event => { try { onEvent(event); } catch { /* observability never breaks setup */ } };

  // The acting adult's own active profile_intake grant, or null. Why one lookup for the view flag and for the writes: the screen
  // shows the consent card exactly when a write would be refused.
  async function ownGrantId({ householdId, adultId }) {
    const { consents: grants } = await consents.listForSubject({ householdId, subjectAdultId: adultId, limit: 50 });
    return grants.find(grant => grant.purpose === SETUP_CONSENT_PURPOSE && grant.status === 'active')?.id ?? null;
  }

  // A consentGrantId in the body is accepted for older clients but never used: a grant named by the client could be another adult's.
  // The write always runs under the acting adult's own grant, and requireGrant re-checks it (subject, purpose, revoked, expiry) at write time.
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

    const members = rows.map(row => ({
      rowId: row.id,
      memberId: row.memberId,
      displayName: (row.memberId && nameOfMember.get(row.memberId)) || row.printedName || '',
      relationToOwner: row.relationToOwner,
      relationPrinted: row.relationPrinted,
      page: row.page,
      state: row.state,
      conditionsAnsweredAt: row.conditionsAnsweredAt,
      insurerCheckAnsweredAt: row.insurerCheckAnsweredAt,
      insuredSince: row.insuredSince,
      listedConditions: row.listedConditions,
    }));

    const machineDeclarations = [];
    for (const member of members.filter(item => item.state === 'confirmed' && item.memberId)) {
      const listedIds = new Set(member.listedConditions?.ids ?? []);
      const listedRaw = member.listedConditions?.raw ?? [];
      // A listed condition is a document reading, never the person's statement, so it has no declared_to_insurer of its own.
      // The reader maps every printed item to a known id or to 'other'; a lone printed item names the 'other' one.
      for (const conditionId of listedIds) {
        machineDeclarations.push({
          memberId: member.memberId, conditionId, ...(conditionId === 'other' && listedRaw.length === 1 ? { conditionLabel: listedRaw[0] } : {}),
          listed: true, declaredToInsurer: null, declarationId: `listed:${member.rowId}:${conditionId}`,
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
      profileConfirmed: Boolean(holding.policyProfileId), members, declarations: machineDeclarations, own, householdMembers,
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
        waitingPed: Number.isInteger(days) ? { days, factId: usableWaiting.sourceIds?.[0] ?? 'waiting_ped', status: usableWaiting.status } : null,
        coverStart: startIso && startFact ? { date: startIso, factId: startFact.sourceIds?.[0] ?? 'start_date', status: startFact.status } : null,
      };
    } catch {
      // Missing or unreadable facts leave the PED result unknown; setup itself must not fail on them.
      return { waitingPed: null, coverStart: null };
    }
  }

  async function readySummary({ holding, state }) {
    const { waitingPed, coverStart } = await pedFacts(holding);
    const today = clock().toISOString().slice(0, 10);
    const people = [];
    for (const member of state.members.filter(item => item.state === 'confirmed')) {
      const conditions = [];
      for (const declaration of state.declarations.filter(item => item.memberId === member.memberId)) {
        const label = declaration.conditionLabel || CONDITION_LABELS[declaration.conditionId] || declaration.conditionId;
        const insuredSince = typeof member.insuredSince === 'string' ? { date: member.insuredSince, rowId: member.rowId } : null;
        const ped = pedWaitingFor({
          waitingPed, coverStart, insuredSince, today,
          declaration: { declaredToInsurer: declaration.declaredToInsurer, listed: declaration.listed, declarationId: declaration.declarationId },
        });
        const days = ped.values.find(value => value.kind === 'duration_days')?.value ?? null;
        const pedText = ped.coveredFrom ? READY_WORDING.pedWait(days, formatDay(ped.coveredFrom)) : ped.state === 'not_declared' ? READY_WORDING.notDeclaredToInsurer : READY_WORDING.pedUnknown;
        const source = declaration.listed ? READY_WORDING.listedInPolicy : READY_WORDING.declaredByYou;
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
      view.householdMembers = state.householdMembers.map(member => ({ memberId: member.id, displayName: member.displayName }));
      view.householdMembersReason = FALLBACK_REASONS[markerOutcome];
    }
    view.members = state.members.filter(member => member.state === 'confirmed').map(member => ({
      rowId: member.rowId, memberId: member.memberId, displayName: member.displayName, relationToOwner: member.relationToOwner,
    }));
    if (view.step === 'ready') {
      const people = await readySummary({ holding, state });
      view.summary = { ...view.summary, people, detailLines: people.map(person => person.line) };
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
    await requireGrant(database, { householdId, grantId, purpose: 'profile_intake', subjectAdultId: adultId, now: clock().toISOString() });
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

  async function applyConditions({ holding, principal, grantId, state, answers }) {
    const { householdId } = holding;
    const adultId = principal.adultId;
    for (const entry of answers.members) {
      const row = state.members.find(item => item.rowId === entry.rowId);
      const listedIds = new Set(row.listedConditions?.ids ?? []);
      for (const conditionId of entry.conditions) {
        if (conditionId === NO_CONDITION_VALUE || listedIds.has(conditionId)) continue;
        const label = conditionId === 'other' ? entry.otherLabel : conditionId;
        // A repeated tap is not a second declaration.
        if (state.own.some(declaration => declaration.memberId === row.memberId && declaration.label === label)) continue;
        await declarations.create({
          householdId, adultId, memberId: row.memberId, kind: 'pre_existing_disease', label, holdingId: holding.id, declaredToInsurer: null, consentGrantId: grantId,
        });
      }
      await memberRepository.markSetupAnswered({ householdId, adultId, holdingId: holding.id, rowId: row.rowId, step: 'conditions' });
    }
  }

  async function applyChecks({ holding, principal, grantId, state, answers }) {
    const { householdId } = holding;
    const adultId = principal.adultId;
    const rowIds = new Set();
    for (const item of answers.items) {
      // One answer is for one declaration: two declarations of the same condition for one person are two questions, each answered alone.
      const target = state.declarations.find(declaration => declaration.declarationId === item.declarationId && declaration.listed === false);
      const declaration = state.own.find(stored => stored.id === target.storedDeclarationId);
      const row = state.members.find(candidate => candidate.memberId === target.memberId && candidate.state === 'confirmed');
      await declarations.update({
        householdId, adultId, declarationId: declaration.id, label: declaration.label, declaredOn: declaration.declaredOn,
        declaredToInsurer: CHECK_ANSWER_TO_FLAG[item.answer], ifMatch: null, consentGrantId: grantId,
      });
      rowIds.add(row.rowId);
    }
    for (const rowId of rowIds) await memberRepository.markSetupAnswered({ householdId, adultId, holdingId: holding.id, rowId, step: 'insurer_check' });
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
    /** The step the owner is on, with its buttons. Same state in, same step out, so a returning owner resumes where they stopped. */
    async view({ holding, principal, products = null }) {
      const setup = await policyHoldings.getSetup({ householdId: holding.householdId, holdingId: holding.id });
      return buildView({ holding: await withCurrentProfile(holding), principal, revision: setup?.revision ?? 0, products });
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
        await applyPolicy({ holding, principal, products, candidateId: preCheck.answers.candidateId });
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
          emit({ event: 'holding_setup.rejected', holdingId: holding.id, step: 'confirm_people', code: SETUP_RESULT_CODES.stepInvalid });
          throw STEP_FAILURES[SETUP_RESULT_CODES.stepInvalid]();
        }
        if (!checked.ok) {
          emit({ event: 'holding_setup.rejected', holdingId: holding.id, step: typeof body.step === 'string' ? body.step.slice(0, 40) : null, code: checked.code });
          throw STEP_FAILURES[checked.code]();
        }
        if (checked.step !== 'confirm_policy') {
          const grantId = await currentGrantId({ householdId, adultId, named: body.consentGrantId });
          const apply = { confirm_people: applyPeople, declare_conditions: applyConditions, check_declared: applyChecks }[checked.step];
          await apply({ holding: fresh, principal, grantId, state, answers: checked.answers });
        }
        const revision = await policyHoldings.recordSetupAnswer({ householdId, holdingId: holding.id, answerHash });
        emit({ event: 'holding_setup.answered', holdingId: holding.id, step: checked.step, outcome: 'accepted', next: nextStep(await loadState({ holding: fresh, principal })) });
        return buildView({ holding: fresh, principal, revision });
      }, { locks: [householdLock(householdId)] });
    },
  });
}
