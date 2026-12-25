// Claim-input service (#501 T3): the in-process read API that builds the claim-route engine's scenario for one household, one event member and
// one hospital, and the write of the owner's stated "cashless here" answer. It exists so the chat card (#503) never reads stored data itself:
// every value reaches the engine through one pipeline (the one chat uses for facts), and what is unknown comes back as missing or as a caveat.
// Deterministic: no model call, no text produced here. Owner only; another household, a non-owner and a missing household all answer the same 404.
//
// Facts: current memory rows, resolved the way chat does (own PDF, insurer wording, owner declaration), then the reviewed-terms overlay under the
// same flag rule as chat, then only the usable statuses; a key with an open conflict counts as absent.
// Stored answer: the owner's cashless answers for one cover are ONE sealed user_declaration row (key claim_cashless_here, scope 'claim'), a list of
// at most 10 { ref, cashless, at } entries, newest first. The hospital ref lives only inside that sealed value, never in a plain column.
// Erasure: the row is a household memory fact of the holding, so revoking the profile_intake grant or erasing the holding or household removes it.

import { findCollectionGrant } from '../repositories/holdings-common.js';
import { SETUP_CONSENT_PURPOSE, SETUP_CONSENT_REQUEST } from '../../contracts/holding-setup.js';
import { CLAIM_INPUT_FACT_KEYS, getPolicyFactKey } from '../../contracts/policy-facts.js';
import { CLAIM_CATALOGUE_V1, CLAIM_SCOPE_KEY } from '../../features/question-planner/index.js';
import { buildScenario } from '../../features/insurance-rules/index.js';
import { chatAnswersOf } from '../../features/insurance-rules/claim-inputs.js';
import { overlayReviewedTerms } from '../../features/insurance-rules/reviewed-overlay.js';
import { quoteHoldsValue } from '../../features/insurance-rules/quote-holds-value.js';
import { resolvedConfirmedFacts } from './memory-service.js';
import { insurerFactPlaces } from './fss-reference-facts.js';
import { conditionsOfMember } from './ped-context.js';

const ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const CASHLESS_KEY = 'claim_cashless_here';
const MAX_CASHLESS_ITEMS = 10;
const MAX_NAME_CHARS = 80;
export { ID as HOSPITAL_ID_PATTERN, MAX_NAME_CHARS as MAX_HOSPITAL_NAME_CHARS };
const MAX_HOLDINGS = 20;
// Same usable statuses as the PED context: a fact the model only suggested or a conflicting one never feeds the engine.
const USABLE_FACT_STATUSES = new Set(['extracted_unverified', 'user_confirmed', 'reviewed_reference']);
// Engine kinds whose cashless network is the public directory's. A group or government network is the TPA's or the scheme's.
const DIRECTORY_KINDS = new Set(['retail_health', 'top_up']);

// Household answers (priority, cash comfort, job exit) have their own keys, so the household read asks only for them and every per-cover
// read is one holding's: per-cover rows of many holdings cannot push a household answer past the repository's list limit (#534 m2, as #550).
const HOUSEHOLD_KEYS = [...new Set(CLAIM_CATALOGUE_V1.filter(item => item.slot.memberScope === 'household').map(item => item.slot.factKey))];
const WAIT_KEYS = ['waiting_ped', 'waiting_maternity', 'waiting_specific', 'waiting_initial'];
const COVER_KEYS = CLAIM_INPUT_FACT_KEYS.filter(key => !HOUSEHOLD_KEYS.includes(key));
const coded = (code, message, statusCode) => Object.assign(new Error(message), { code, statusCode });
// Same 404 for a missing household, another household and a non-owner member, as the cover profile does.
const notFound = () => coded('HOLDING_NOT_FOUND', 'The household was not found.', 404);
const invalidHospital = () => coded('HOSPITAL_REQUEST_INVALID', 'Hospital request was invalid.', 400);

/** `nh:<id>` for a directory hospital, else `name:<lowercase, whitespace collapsed, at most 80 characters>`. Null when neither is usable. */
export function hospitalRefsOf(hospital) {
  const refs = [];
  if (typeof hospital?.networkHospitalId === 'string' && ID.test(hospital.networkHospitalId)) refs.push(`nh:${hospital.networkHospitalId}`);
  if (typeof hospital?.name === 'string') {
    const name = hospital.name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_CHARS).trim();
    if (name !== '') refs.push(`name:${name}`);
  }
  return refs;
}

// A hospital the card cannot name is not used: every cover goes back to asking cashless-here.
const withoutCashless = covers => Object.fromEntries(Object.entries(covers).map(([id, { cashlessHere, ...rest }]) => [id, rest]));

function cashlessListOf(fact) {
  try {
    const list = JSON.parse(fact?.value?.text ?? '[]');
    return Array.isArray(list)
      ? list.filter(item => typeof item?.ref === 'string' && typeof item.cashless === 'boolean').slice(0, MAX_CASHLESS_ITEMS)
      : [];
  } catch { return []; }
}

export function createClaimInputsService({
  database, households, holdingRepository, memoryFacts, holdingMemberRepository, declarations, hospitalRepository, insurerOf,
  reviewedTerms = null, fssLinks = null, env = process.env, clock = () => new Date(), findGrant = findCollectionGrant,
}) {
  for (const [name, dependency] of Object.entries({ database, households, holdingRepository, memoryFacts, holdingMemberRepository, declarations, hospitalRepository, insurerOf })) {
    if (!dependency) throw new TypeError(`${name} is required.`);
  }
  // Same flag rule as chat-v1-service.js: exactly "true" and both ports present.
  const reviewedTermsOn = () => env.REVIEWED_TERMS_ENABLED === 'true' && Boolean(reviewedTerms) && Boolean(fssLinks);

  async function requireOwner({ householdId, adultId }) {
    if (typeof householdId !== 'string' || !ID.test(householdId) || typeof adultId !== 'string') throw notFound();
    const roles = await households.listActiveRoles(householdId, adultId);
    if (!roles.some(item => item.role === 'owner')) throw notFound();
  }

  // The facts of one holding the way chat reads them (design decision 7). Each fact carries its printed quote when one exists, for the engine's terms.
  async function factsOf({ householdId, holdingId, onRows = null }) {
    const rows = await holdingRepository.currentMemory({ householdId, holdingId });
    const insurerPlaces = insurerFactPlaces(rows);
    const places = new Map(await holdingRepository.ownFactSources({ householdId, rows }));
    for (const [id, place] of insurerPlaces) places.set(id, place);
    if (onRows) await onRows({ rows, places });
    let facts = [];
    for (const fact of resolvedConfirmedFacts(rows, { includeUnverified: true })) {
      // An unchecked insurer reading counts only with its printed quote that holds the value (chat's rule, without the repair step).
      if (fact.sourceTier === 'ida_wording' && fact.status === 'extracted_unverified') {
        const quote = insurerPlaces.get(fact.sourceIds[0])?.quote;
        if (!quote || !quoteHoldsValue(getPolicyFactKey(fact.factKey)?.type, fact.value, quote)) continue;
      }
      facts.push({ ...fact, holdingId });
    }
    const pendingConflicts = await holdingRepository.listConflicts({ householdId, holdingId, pendingOnly: true });
    const conflictKeys = new Set(pendingConflicts.map(conflict => conflict.factKey));
    if (reviewedTermsOn()) {
      // A failing link or terms read skips the overlay for this holding; the base facts stand.
      try {
        const link = await fssLinks.linkFor(holdingId);
        const versionId = link && link.householdId === householdId && link.versionId ? link.versionId : null;
        if (versionId) {
          const reviewed = await reviewedTerms.listCurrent({ versionId });
          const overlaid = overlayReviewedTerms({ facts, reviewed, holdingId, conflictKeys });
          facts = overlaid.facts;
          for (const [id, place] of overlaid.places) places.set(id, place);
        }
      } catch { /* base facts stay as they are */ }
    }
    return facts
      .filter(fact => USABLE_FACT_STATUSES.has(fact.status) && !conflictKeys.has(fact.factKey))
      .map(fact => ({ factKey: fact.factKey, status: fact.status, sourceTier: fact.sourceTier, value: fact.value, quote: places.get(fact.sourceIds?.[0])?.quote ?? null }));
  }

  // The treatment sub-limits of one holding. They are stored under a scope key, which the shared fact resolver drops, so they are resolved here one scope
  // at a time with the same status and quote filters. They leave in their own field: no other caller of the facts sees them. A dispute keeps its scope
  // but no value, so the estimate loses its amount instead of using one side.
  async function scopedSubLimitsOf({ householdId, holdingId, rows, places }) {
    const byScope = new Map();
    for (const row of rows) {
      if (row.factKey !== 'sub_limit' || typeof row.scopeKey !== 'string') continue;
      byScope.set(row.scopeKey, [...(byScope.get(row.scopeKey) ?? []), row]);
    }
    // One document printing two readings opens no conflict row, and the shared resolver drops the reading: say so here.
    const lost = ['room_rent_limit', 'room_rent_text', 'room_category', 'sub_limit'].filter(key => rows.some(row => row.factKey === key && row.scopeKey === '' && row.status === 'conflicting')
      && !resolvedConfirmedFacts(rows.filter(row => row.factKey === key), { includeUnverified: true }).length)
      .map(factKey => ({ factKey, scopeKey: '', holdingId, status: 'conflicting', sourceTier: null, value: null, quote: null, documentId: null, page: null }));
    if (byScope.size === 0) return lost;
    const open = [...byScope.keys()].some(key => key !== '') ? await holdingRepository.listConflicts({ householdId, holdingId, pendingOnly: true, allScopes: true }) : [];
    const disputed = new Set(open.filter(conflict => conflict.factKey === 'sub_limit').map(conflict => conflict.scopeKey));
    const out = [...lost];
    for (const [scopeKey, scopeRows] of byScope) {
      const entry = { factKey: 'sub_limit', scopeKey, holdingId };
      const [fact] = resolvedConfirmedFacts(scopeRows.map(row => ({ ...row, scopeKey: '' })), { includeUnverified: true });
      const stated = scopeRows.some(row => row.tier === 'user_declaration' && row.status === 'user_confirmed');
      // A treatment limit the owner only stated, with no document row that resolves, removes the amount too: it proves neither a cap nor its absence.
      const statedOnly = { ...entry, status: 'stated', sourceTier: 'user_declaration', value: null, quote: null, documentId: null, page: null };
      // The joined quotes only show which treatments the line names (a list line is stored under one of them); a dispute never prints them.
      const disputedEntry = () => ({ ...entry, status: 'conflicting', sourceTier: null, value: null, quote: scopeRows.map(row => places.get(row.id)?.quote).filter(Boolean).join(' ') || null, documentId: null, page: null });
      // The unscoped slot already reaches the card through the shared resolver; only a limit it drops is added here.
      if (scopeKey === '') { if (!fact && stated && !scopeRows.some(row => row.tier !== 'user_declaration' && row.status !== 'unknown')) out.push(statedOnly); continue; }
      if (disputed.has(scopeKey) || (!fact && scopeRows.some(row => row.status === 'conflicting' || (row.tier === 'own_pdf' && row.status === 'extracted_unverified')))) { out.push(disputedEntry()); continue; }
      if (!fact || !USABLE_FACT_STATUSES.has(fact.status)) { if (stated) out.push(statedOnly); continue; }
      const place = places.get(fact.sourceIds[0]);
      const quote = place?.quote ?? null;
      if (fact.sourceTier === 'ida_wording' && fact.status === 'extracted_unverified' && (!quote || !quoteHoldsValue('money', fact.value, quote))) {
        // Insurer wording that does not show its own value may still name a limit on this treatment, so it is kept without a number.
        if (stated) out.push(statedOnly);
        out.push({ ...disputedEntry(), reason: 'unproven' });
        continue;
      }
      // An owner's choice carries the rows it rests on, so the card can tell whether a document stands behind it.
      out.push({ ...entry, status: fact.status, sourceTier: fact.sourceTier, value: fact.value, quote, documentId: place?.documentId ?? null, page: place?.page ?? null, ...(fact.sourceTier === 'user_declaration' && { sourceIds: fact.sourceIds }) });
    }
    return out;
  }

  // The waits of one holding the shared fact resolver drops: a specific-illness wait is stored under the illness it was read for, and a wait that one
  // document prints with two lengths opens no conflict row. Same status and quote rules as the facts; a dispute keeps its scope but no value.
  async function scopedWaitsOf({ householdId, holdingId, rows, places }) {
    // The resolver serves the own-schedule row and drops the insurer wording; a wording that prints another length is passed along beside it.
    const rivalOf = (factKey, scopeKey, fact) => {
      const wording = rows.find(row => row.tier === 'ida_wording' && row.factKey === factKey && row.scopeKey === scopeKey && USABLE_FACT_STATUSES.has(row.status) && Number.isInteger(row.value?.days));
      return wording && wording.value.days !== fact.value?.days ? { rival: { value: wording.value, status: wording.status, quote: places.get(wording.id)?.quote ?? wording.reference?.quote ?? null } } : {};
    };
    const entry = (factKey, scopeKey, fact = null, place = null) => ({
      factKey, scopeKey, holdingId, status: fact?.status ?? 'conflicting', sourceTier: fact?.sourceTier ?? null, value: fact?.value ?? null, sourceIds: fact ? [...fact.sourceIds] : [],
      ...(fact?.sourceTier === 'own_pdf' ? rivalOf(factKey, scopeKey, fact) : {}),
      quote: place?.quote ?? null, documentId: place?.documentId ?? null, page: place?.page ?? null,
    });
    const out = WAIT_KEYS.filter(key => rows.some(row => row.factKey === key && row.scopeKey === '' && row.status === 'conflicting')
      && !resolvedConfirmedFacts(rows.filter(row => row.factKey === key), { includeUnverified: true }).length).map(key => entry(key, ''));
    for (const factKey of WAIT_KEYS) {
      const [fact] = resolvedConfirmedFacts(rows.filter(row => row.factKey === factKey), { includeUnverified: true });
      const own = fact?.sourceTier === 'own_pdf' ? entry(factKey, '', fact, fact.sourceIds.map(id => places.get(id)).find(item => item?.quote)) : null;
      if (own?.rival) out.push(own);
    }
    const scoped = rows.filter(row => row.factKey === 'waiting_specific' && typeof row.scopeKey === 'string' && row.scopeKey !== '');
    if (scoped.length === 0) return out;
    const open = await holdingRepository.listConflicts({ householdId, holdingId, pendingOnly: true, allScopes: true });
    for (const scopeKey of new Set(scoped.map(row => row.scopeKey))) {
      const scopeRows = scoped.filter(row => row.scopeKey === scopeKey);
      const [fact] = resolvedConfirmedFacts(scopeRows.map(row => ({ ...row, scopeKey: '' })), { includeUnverified: true });
      if (open.some(conflict => conflict.factKey === 'waiting_specific' && conflict.scopeKey === scopeKey) || (!fact && scopeRows.some(row => row.status === 'conflicting'))) { out.push(entry('waiting_specific', scopeKey)); continue; }
      if (!fact) continue;
      // An unchecked insurer reading whose quote does not show its length still counts, but without that quote, so no date is printed from it.
      const unchecked = fact.sourceTier === 'ida_wording' && fact.status === 'extracted_unverified';
      const place = fact.sourceIds.map(id => places.get(id)).find((item, at) => item?.quote && ((at === 0 && !unchecked) || quoteHoldsValue('duration', fact.value, item.quote)));
      out.push(entry('waiting_specific', scopeKey, fact, place));
    }
    return out;
  }

  // The owner's claim rows: the household's (holding_id NULL) and each holding's per-cover answers by key. A cut-short list could drop a stated
  // answer and let the engine fall back to its default (money first), so any truncated read fails closed: no scenario is built from it.
  async function claimRows({ householdId, adultId, holdingRows }) {
    const reads = [memoryFacts.listCurrent({ householdId, adultId, tier: 'user_declaration', factKeys: HOUSEHOLD_KEYS })];
    for (const row of holdingRows) reads.push(memoryFacts.listCurrent({ householdId, adultId, holdingId: row.id, tier: 'user_declaration', factKeys: COVER_KEYS }));
    const lists = await Promise.all(reads);
    if (lists.some(list => list.truncated)) throw coded('CLAIM_INPUTS_TRUNCATED', 'The stored claim answers could not be read in full.', 503);
    const [household, ...covers] = lists;
    return [...household.facts.filter(fact => fact.holdingId === null), ...covers.flatMap(list => list.facts)]
      .filter(fact => fact.scopeKey === CLAIM_SCOPE_KEY && fact.status === 'user_confirmed');
  }

  async function directoryCashless({ holding, hospital, asOf }) {
    if (!DIRECTORY_KINDS.has(holding.kind) || typeof hospital?.networkHospitalId !== 'string' || !ID.test(hospital.networkHospitalId)) return null;
    const insurerId = await insurerOf({ id: holding.id, householdId: holding.householdId, policyProfileId: holding.policyProfileId });
    if (!insurerId) return null;
    const row = await hospitalRepository.byId({ id: hospital.networkHospitalId });
    if (!row || (row.insurerId !== null && row.insurerId !== insurerId)) return null;
    if ((row.validFrom && row.validFrom > asOf) || (row.validTo && row.validTo < asOf)) return null;
    return row.cashless;
  }

  // The holding rows of the household, in the order buildScenario reads them. Read only.
  const holdingRowsOf = householdId => database.many(
    `SELECT id, household_id, policy_profile_id, kind, kind_source, claim_primary FROM policy_holdings
     WHERE household_id = ? AND status IN ('parsed', 'conflicts', 'ready') ORDER BY created_at, id LIMIT ?`, [householdId, MAX_HOLDINGS]);

  // Those holdings as buildScenario and chatAnswersOf take them, plus each holding's stored member rows. Read only.
  async function holdingsOf({ householdId, adultId, holdingRows, answerRows, hospital, asOf, scopedSubLimits = null, scopedWaits = null }) {
    const holdings = [];
    const memberRowsByHolding = new Map();
    for (const row of holdingRows) {
      const holding = { id: row.id, householdId: row.household_id, policyProfileId: row.policy_profile_id, kind: row.kind };
      const stored = (await holdingMemberRepository.list({ householdId, adultId, holdingId: row.id })).members;
      memberRowsByHolding.set(row.id, stored);
      const answers = {};
      for (const fact of answerRows.filter(item => item.holdingId === row.id)) answers[fact.factKey] = { value: fact.value, createdAt: fact.createdAt };
      holdings.push({
        id: row.id, kind: row.kind, kindSource: row.kind_source, claimPrimary: row.claim_primary ?? null,
        memberRows: stored.filter(item => item.state === 'confirmed' && typeof item.memberId === 'string').map(item => ({ memberId: item.memberId, insuredSince: typeof item.insuredSince === 'string' ? item.insuredSince : null })),
        facts: await factsOf({
          householdId, holdingId: row.id,
          onRows: scopedSubLimits && (async read => { scopedSubLimits.push(...await scopedSubLimitsOf({ householdId, holdingId: row.id, ...read }));
            scopedWaits?.push(...await scopedWaitsOf({ householdId, holdingId: row.id, ...read }));
          }),
        }),
        answers,
        cashlessList: cashlessListOf(answerRows.find(item => item.holdingId === row.id && item.factKey === CASHLESS_KEY)),
        directoryCashless: await directoryCashless({ holding, hospital, asOf }),
      });
    }

    return { holdings, memberRowsByHolding };
  }

  /**
   * @param {{ householdId: string, principal: { adultId: string }, eventMemberId: string, eventCategory?: string|null,
   *   hospital: { networkHospitalId?: string, name?: string }, asOf: string }} input
   * @returns {Promise<{ ready: boolean, scenario: object|null, missing: object[], unknown: object[], assumptions: object[], provenance: object }>}
   */
  async function scenarioFor({ householdId, principal, eventMemberId, eventCategory = null, hospital = {}, asOf }) {
    const adultId = principal?.adultId;
    await requireOwner({ householdId, adultId });
    if (typeof asOf !== 'string' || !ISO_DAY.test(asOf)) throw coded('HOLDING_INPUT_INVALID', 'asOf must be an ISO date.', 400);
    const member = typeof eventMemberId === 'string' && ID.test(eventMemberId)
      ? await database.one('SELECT id FROM household_members WHERE id = ? AND household_id = ?', [eventMemberId, householdId]) : null;
    if (!member) throw coded('MEMBER_NOT_FOUND', 'Member not found.', 404);

    const holdingRows = await holdingRowsOf(householdId);
    const answerRows = await claimRows({ householdId, adultId, holdingRows });
    const { declarations: allDeclarations } = await declarations.list({ householdId, adultId });
    const { facts: disputeFacts } = await memoryFacts.listCurrent({ householdId, adultId, factKeys: ['listed_condition_disputed'], tier: 'user_declaration' });
    const hospitalRefs = hospitalRefsOf(hospital);
    const { holdings, memberRowsByHolding } = await holdingsOf({ householdId, adultId, holdingRows, answerRows, hospital, asOf });

    // The people the engine needs: the patient and everyone on a cover. Conditions come from the PED-context join, one observation per cover.
    const memberIds = new Set([eventMemberId, ...holdings.flatMap(holding => holding.memberRows.map(item => item.memberId))]);
    const members = [...memberIds].map(id => {
      const observations = [];
      for (const holding of holdings) {
        const covers = holding.memberRows.some(item => item.memberId === id);
        if (!covers) continue;
        const own = allDeclarations.filter(item => item.holdingId === null || item.holdingId === holding.id);
        for (const entry of conditionsOfMember(id, { rows: memberRowsByHolding.get(holding.id), declarations: own, disputeFacts })) {
          observations.push({
            conditionId: entry.id,
            listed: entry.listedRow !== null && entry.disputedFactId === null,
            declaredToInsurer: typeof entry.declaration?.declaredToInsurer === 'boolean' ? entry.declaration.declaredToInsurer : null,
          });
        }
      }
      return { id, observations };
    });

    const household = { answers: Object.fromEntries(answerRows.filter(item => item.holdingId === null).map(item => [item.factKey, item.value])) };
    return buildScenario({ asOf, eventMemberId, eventCategory, hospitalRef: hospitalRefs, household, members, holdings });
  }

  /**
   * Stores the owner's answer for one hospital on one cover. Needs the acting adult's profile_intake grant (403 CONSENT_REQUIRED without it).
   * The list keeps at most 10 entries, newest first, and an entry with the same ref replaces the old one.
   */
  async function recordCashlessHere({ householdId, adultId, holdingId, hospital, cashless }) {
    await requireOwner({ householdId, adultId });
    const [ref] = hospitalRefsOf(hospital);
    if (!ref) throw invalidHospital();
    if (typeof cashless !== 'boolean') throw coded('QUESTION_ANSWER_INVALID', 'cashless must be true or false.', 400);
    if (typeof holdingId !== 'string' || !ID.test(holdingId)) throw coded('HOLDING_NOT_FOUND', 'Holding not found.', 404);
    const holding = await database.one('SELECT id FROM policy_holdings WHERE id = ? AND household_id = ?', [holdingId, householdId]);
    if (!holding) throw coded('HOLDING_NOT_FOUND', 'Holding not found.', 404);

    const at = clock().toISOString();
    const consentGrantId = await findGrant(database, {
      householdId, purpose: SETUP_CONSENT_PURPOSE, subjectAdultId: adultId, scope: SETUP_CONSENT_REQUEST.scopes[0], now: at,
    });
    if (!consentGrantId) throw coded('CONSENT_REQUIRED', 'Consent is required before this answer can be stored.', 403);

    const { facts } = await memoryFacts.listCurrent({ householdId, adultId, holdingId, tier: 'user_declaration', factKeys: [CASHLESS_KEY] });
    const current = cashlessListOf(facts.find(fact => fact.scopeKey === CLAIM_SCOPE_KEY && fact.status === 'user_confirmed'));
    const next = [{ ref, cashless, at }, ...current.filter(item => item.ref !== ref)].slice(0, MAX_CASHLESS_ITEMS);
    const result = await memoryFacts.insertFact({
      householdId, adultId, holdingId, memberId: null, memberScope: 'policy', factKey: CASHLESS_KEY, scopeKey: CLAIM_SCOPE_KEY,
      tier: 'user_declaration', status: 'user_confirmed', value: { text: JSON.stringify(next) }, consentGrantId, captureMethod: 'box_confirm',
    });
    return { stored: result.written, count: next.length };
  }

  /**
   * #501/#503 R19: the owner's stored claim answers in the chat card's input shape (chatAnswersOf), for the chat claim-route port. Same owner check
   * and the same rows as scenarioFor, with no hospital (chat reads none from the message). Read only: no write, no new store, no event.
   * hospitalName: the one stored hospital chatAnswersOf picked, named from the directory row for an nh: ref or from the owner's own stored name.
   * @returns {Promise<{ covers: object, household: object, hospitalRef: string|null, hospitalName: string|null }>}
   */
  async function chatAnswersFor({ householdId, principal, asOf }) {
    const adultId = principal?.adultId;
    await requireOwner({ householdId, adultId });
    if (typeof asOf !== 'string' || !ISO_DAY.test(asOf)) throw coded('HOLDING_INPUT_INVALID', 'asOf must be an ISO date.', 400);
    const holdingRows = await holdingRowsOf(householdId);
    const answerRows = await claimRows({ householdId, adultId, holdingRows });
    const scopedSubLimits = [];
    const scopedWaits = [];
    const { holdings } = await holdingsOf({ householdId, adultId, holdingRows, answerRows, hospital: {}, asOf, scopedSubLimits, scopedWaits });
    const household = { answers: Object.fromEntries(answerRows.filter(item => item.holdingId === null).map(item => [item.factKey, item.value])) };
    const answers = { ...chatAnswersOf({ asOf, holdings, household }), ...(scopedSubLimits.length > 0 ? { scopedSubLimits } : {}), ...(scopedWaits.length > 0 ? { scopedWaits } : {}) };
    let hospitalName = null;
    if (answers.hospitalRef?.startsWith('nh:')) hospitalName = (await hospitalRepository.byId({ id: answers.hospitalRef.slice(3) }))?.name ?? null;
    else if (answers.hospitalRef?.startsWith('name:')) hospitalName = answers.hospitalRef.slice(5);
    if (typeof hospitalName !== 'string' || hospitalName.trim() === '') return { ...answers, hospitalRef: null, hospitalName: null, covers: withoutCashless(answers.covers) };
    return { ...answers, hospitalName: hospitalName.trim().slice(0, MAX_NAME_CHARS) };
  }

  return Object.freeze({ scenarioFor, recordCashlessHere, chatAnswersFor });
}
