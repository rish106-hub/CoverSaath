// Claim questions for one holding (#501 T2): the write path that feeds the claim-route engine. Deterministic: no model call and no text is
// produced here; the client renders the reviewed claim catalogue (FOR LEGAL REVIEW).
//
// Where an answer lives:
//   * Memory items are sealed user_declaration rows in household_memory_facts under the fixed scope key 'claim' (so they stay out of the fact
//     lists and chat), written by MemoryFactRepository.insertFact under the household's profile_intake grant. A per-cover answer carries the
//     holding id; a household answer (priority, cash comfort, job exit) carries none. They are household memory facts, not profile_answers,
//     because profile_answers is per case and has no consent-grant column, so a revoked grant could not erase it.
//   * Holding items (cover kind, government-scheme primary) are columns of the holding, written through PolicyHoldingRepository.
// Every stored answer, holding items included, needs the same profile_intake grant as an intake tap and fails closed with 403 CONSENT_REQUIRED.
// "Not sure" stores nothing. A group tap only fills a gap: a usable reading of the same term hides the question.

import { findCollectionGrant } from '../repositories/holdings-common.js';
import { SETUP_CONSENT_PURPOSE, SETUP_CONSENT_REQUEST } from '../../contracts/holding-setup.js';
import {
  CLAIM_CATALOGUE_V1, CLAIM_CATALOGUE_VERSION, CLAIM_HOLDING_QUESTIONS, CLAIM_SCOPE_KEY, recordAnswer, recordHoldingAnswer,
} from '../../features/question-planner/index.js';
import { optionIdsOf, storedValueOf } from './intake-questions-service.js';


const ENGINE_KIND_OF = Object.freeze({ retail_health: 'retail', group_health: 'group', top_up: 'top_up', govt_scheme: 'govt' });
// The readings that make a group tap pointless: a printed or reviewed value of the same term. Keyed by the memory item that would ask it.
const READING_KEYS_OF = Object.freeze({
  claim_ped_day_one: ['waiting_ped'], claim_ped_wait_band: ['waiting_ped'],
  claim_maternity_day_one: ['waiting_maternity'], claim_maternity_wait_band: ['waiting_maternity'],
  claim_room_limit_applies: ['room_rent_limit', 'room_rent_text'], claim_room_cap_band: ['room_rent_limit', 'room_rent_text'],
  claim_copay_applies: ['copay_percent'], claim_copay_band: ['copay_percent'],
});
// Same usable statuses as the PED context: a conflicting or unknown reading counts as absent.
const USABLE_STATUSES = new Set(['extracted_unverified', 'user_confirmed', 'reviewed_reference']);
const READING_KEYS = [...new Set(Object.values(READING_KEYS_OF).flat())];
const CLAIM_ANSWER_KEYS = CLAIM_CATALOGUE_V1.map(item => item.slot.factKey);
// Household answers (priority, cash comfort, job exit) have their own keys, so the household-wide read asks only for them and stays far under
// the repository's list limit however many holdings the household has (#534 m2).
const HOUSEHOLD_ANSWER_KEYS = [...new Set(CLAIM_CATALOGUE_V1.filter(item => item.slot.memberScope === 'household').map(item => item.slot.factKey))];

const invalid = (message, code = 'QUESTION_ANSWER_INVALID') => Object.assign(new Error(message), { code, statusCode: 400 });

// parent id -> [{ parent, trigger }] for every follow-up target of the claim catalogue.
const PARENTS = new Map();
for (const item of CLAIM_CATALOGUE_V1) {
  for (const [trigger, targets] of Object.entries(item.followups)) for (const target of targets) PARENTS.set(target, [...(PARENTS.get(target) ?? []), { parent: item.id, trigger }]);
}

/** The client-facing part of a claim question: wording, input and flags. No slot, bucket or scoring internals. */
export function claimCatalogueEntry(id) {
  const item = CLAIM_CATALOGUE_V1.find(entry => entry.id === id) ?? CLAIM_HOLDING_QUESTIONS.find(entry => entry.id === id);
  if (!item) return null;
  return {
    id: item.id, prompt: item.prompt, why: item.why, input: item.input, sensitivity: item.sensitivity, phase: item.phase,
    perMember: false, followups: item.followups, legalReview: item.legalReview,
    scope: item.slot?.memberScope === 'household' ? 'household' : 'policy',
  };
}

export function createClaimQuestionsService({ database, memoryFacts, policyHoldings, clock = () => new Date(), findGrant = findCollectionGrant }) {
  if (!database || !memoryFacts || !policyHoldings) throw new TypeError('database, memoryFacts and policyHoldings are required.');

  async function holdingState(holding) {
    const row = await database.one('SELECT kind, kind_source, claim_primary FROM policy_holdings WHERE id = ? AND household_id = ?', [holding.id, holding.householdId]);
    if (!row) throw Object.assign(new Error('Holding not found.'), { code: 'HOLDING_NOT_FOUND', statusCode: 404 });
    return { kind: row.kind, kindSource: row.kind_source, claimPrimary: row.claim_primary ?? null };
  }

  // The reads that decide what is offered, shared by questions() and answer() so a question that is not offered cannot be answered.
  async function context({ holding, adultId }) {
    const state = await holdingState(holding);
    const engineKind = ENGINE_KIND_OF[state.kind] ?? null;
    const householdKinds = new Set((await database.many('SELECT kind FROM policy_holdings WHERE household_id = ?', [holding.householdId])).map(row => ENGINE_KIND_OF[row.kind]).filter(Boolean));
    const [own, everyone] = await Promise.all([
      memoryFacts.listCurrent({ householdId: holding.householdId, adultId, holdingId: holding.id, factKeys: [...CLAIM_ANSWER_KEYS, ...READING_KEYS] }),
      memoryFacts.listCurrent({ householdId: holding.householdId, adultId, tier: 'user_declaration', factKeys: HOUSEHOLD_ANSWER_KEYS }),
    ]);
    // Answers by question id: per-cover answers of this holding, household answers (holding_id NULL) of the whole household.
    const answers = new Map();
    for (const item of CLAIM_CATALOGUE_V1) {
      const household = item.slot.memberScope === 'household';
      // A cut-short household list could miss an answer: fail closed (treat the household question as answered, never re-ask it).
      if (household && everyone.truncated) { answers.set(item.id, []); continue; }
      const fact = (household ? everyone.facts.filter(f => f.holdingId === null) : own.facts)
        .find(f => f.tier === 'user_declaration' && f.factKey === item.slot.factKey && f.scopeKey === CLAIM_SCOPE_KEY && f.status === 'user_confirmed');
      if (fact) answers.set(item.id, optionIdsOf(fact.value));
    }
    return { state, engineKind, householdKinds, answers, own };
  }

  // True when the item is for this holding's kind (per-cover) or for a kind the household holds (household), and a band's parent holds its trigger.
  function isOffered(item, { engineKind, householdKinds, answers }) {
    const household = item.slot.memberScope === 'household';
    if (household ? !item.kinds.some(kind => householdKinds.has(kind)) : !(engineKind && item.kinds.includes(engineKind))) return false;
    const links = PARENTS.get(item.id);
    return !links || links.some(({ parent, trigger }) => answers.get(parent)?.includes(trigger));
  }

  async function questions({ holding, adultId }) {
    const ctx = await context({ holding, adultId });
    const { state, engineKind, answers, own } = ctx;
    const hasReading = keys => own.facts.some(f => keys.includes(f.factKey) && f.scopeKey === '' && USABLE_STATUSES.has(f.status));

    const ids = [];
    if (state.kindSource !== 'owner') ids.push('claim.cover_kind');
    if (engineKind === 'govt' && state.claimPrimary === null) ids.push('claim.govt_primary');
    for (const item of CLAIM_CATALOGUE_V1) {
      if (!isOffered(item, ctx) || answers.has(item.id)) continue;
      const readingKeys = READING_KEYS_OF[item.slot.factKey];
      if (readingKeys && hasReading(readingKeys)) continue;
      ids.push(item.id);
    }
    return {
      catalogueVersion: CLAIM_CATALOGUE_VERSION, holdingId: holding.id,
      questions: ids.map(questionId => ({ questionId, memberId: null })),
      catalogue: Object.fromEntries(ids.map(id => [id, claimCatalogueEntry(id)])),
    };
  }

  async function answer({ holding, adultId, body }) {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalid('The body must be an object.', 'INTAKE_REQUEST_INVALID');
    // The grant is always the acting adult's own setup grant; a client-named one is refused so the consent card and the write cannot disagree.
    if (body.consentGrantId !== undefined) throw invalid('consentGrantId is not accepted here.');
    // No claim question is per member; a falsy-but-present memberId (0, '') must not slip past the recorders' truthiness test.
    if (body.memberId !== undefined && body.memberId !== null) throw invalid('This question is not per member.');
    const isHoldingQuestion = CLAIM_HOLDING_QUESTIONS.some(item => item.id === body.questionId);
    const recorded = isHoldingQuestion
      ? recordHoldingAnswer({ questionId: body.questionId, memberId: null, optionIds: body.optionIds, catalogueVersion: body.catalogueVersion })
      : recordAnswer({
        questionId: body.questionId, memberId: null, optionIds: body.optionIds, catalogueVersion: body.catalogueVersion,
        catalogue: CLAIM_CATALOGUE_V1, expectedVersion: CLAIM_CATALOGUE_VERSION,
      });
    // A question that questions() would not offer is refused before any consent lookup or write: wrong cover kind, a household kind not held, or a band without its trigger.
    if (!isHoldingQuestion) {
      const item = CLAIM_CATALOGUE_V1.find(entry => entry.id === recorded.questionId);
      if (!isOffered(item, await context({ holding, adultId }))) throw invalid('This question is not available for this cover.');
    }
    // Mirrors questions(): the claim-first question is offered on a government scheme only, so any answer on another cover is refused here.
    if (recorded.questionId === 'claim.govt_primary' && (await context({ holding, adultId })).engineKind !== 'govt') throw invalid('This question is not available for this cover.');
    const stores = isHoldingQuestion ? recorded.value !== null : recorded.writeMemoryRow;
    const status = stores ? 'user_confirmed' : 'unknown';
    if (!stores) return { questionId: body.questionId, status, stored: false, followupsActivated: [] };

    // Same lookup as the intake taps: the consent card and this write must agree on which grant counts. A holding answer needs it too,
    // because the cover kind of an employer or government scheme hints at employment (FOR LEGAL REVIEW).
    const consentGrantId = await findGrant(database, {
      householdId: holding.householdId, purpose: SETUP_CONSENT_PURPOSE, subjectAdultId: adultId, scope: SETUP_CONSENT_REQUEST.scopes[0], now: clock().toISOString(),
    });
    if (!consentGrantId) throw Object.assign(new Error('Consent is required before this answer can be stored.'), { code: 'CONSENT_REQUIRED', statusCode: 403 });

    if (isHoldingQuestion) {
      if (recorded.questionId === 'claim.cover_kind') await policyHoldings.setKind({ householdId: holding.householdId, adultId, holdingId: holding.id, kind: recorded.value, consentGrantId });
      else await policyHoldings.setPrimary({ householdId: holding.householdId, adultId, holdingId: holding.id, primary: recorded.value, consentGrantId });
      return { questionId: recorded.questionId, status, stored: true, followupsActivated: [] };
    }
    const result = await memoryFacts.insertFact({
      householdId: holding.householdId, adultId, holdingId: recorded.memberScope === 'household' ? null : holding.id, memberId: null, memberScope: recorded.memberScope,
      factKey: recorded.factKey, scopeKey: CLAIM_SCOPE_KEY, tier: 'user_declaration', status: 'user_confirmed',
      value: storedValueOf(recorded), consentGrantId, captureMethod: recorded.captureMethod,
    });
    // Only ids and booleans go back: the value the person picked is already on their screen.
    return { questionId: recorded.questionId, status, stored: result.written, followupsActivated: recorded.followupsActivated };
  }

  return { questions, answer };
}
