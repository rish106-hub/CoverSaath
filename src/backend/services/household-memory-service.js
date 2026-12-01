import { compose } from '../../features/household-memory/index.js';
import { DISPUTE_FACT_KEY } from '../../features/holding-setup/index.js';
import { disputesByMember, isDisputedLabel } from './listed-disputes-join.js';
import { holdingsEnabled } from './holdings-flag.js';
import { memoryEnabled } from './memory-service.js';

// Household Cover Memory service (ADR 0041): gathers the rows of every holding of one household and hands them to the pure composer
// (features/household-memory/compose.js), which writes the 14-section file. It exists so Priya, who holds two policies, gets one file of her
// family's cover instead of one memory document per policy.
// All I/O lives here; the composer stays pure. Nothing is written, no table, no stored file, no model call: the file is rendered on demand
// from rows that already have their own erasure paths (invariant 3), so there is nothing new to erase.
// A holding whose document grant is withdrawn is passed to the composer as { id, createdAt, unreadable: true } and nothing else of it is read,
// so one withdrawn grant hides that policy only and never the whole file.
// The pincode picked for the nearby-hospital lookup is used for that one query and never returned or logged.

const coded = (code, message, statusCode) => Object.assign(new Error(message), { code, statusCode });
// Same code and message as memory-document.js requireOwnedHolding: a stranger and a non-owner must not tell the two cases apart.
const notFound = () => coded('HOLDING_NOT_FOUND', 'The holding was not found.', 404);
const ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const PINCODE = /^[0-9]{6}$/;
const MAX_HOLDINGS = 20;
const NEARBY_MAX = 5;

const isoDay = value => {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return typeof value === 'string' ? value.slice(0, 10) : null;
};

export function createHouseholdMemoryService({
  database, holdingRepository, holdings, repository, declarations, memoryFacts, premiums, households, policyDigests, insurerContacts, networkHospitals,
  hospitalRepository, personRecordRepository, userDataRepository, env = process.env, clock = () => new Date(),
}) {
  for (const [name, dependency] of Object.entries({
    database, holdingRepository, holdings, repository, declarations, memoryFacts, premiums, households, policyDigests, insurerContacts, networkHospitals,
    hospitalRepository, personRecordRepository, userDataRepository,
  })) if (!dependency) throw new TypeError(`${name} is required.`);

  const requireEnabled = () => {
    if (!holdingsEnabled(env)) throw coded('HOLDINGS_DISABLED', 'Holdings are disabled.', 503);
    if (!memoryEnabled(env)) throw coded('MEMORY_DISABLED', 'Memory is disabled.', 503);
  };

  async function requireOwner({ householdId, adultId }) {
    if (typeof householdId !== 'string' || !ID.test(householdId) || typeof adultId !== 'string') throw notFound();
    const roles = await households.listActiveRoles(householdId, adultId);
    if (!roles.some(item => item.role === 'owner')) throw notFound();
  }

  // Same holding set as chat's gatherContext (chat-v1-service.js), oldest first.
  const holdingIdsOf = async householdId => (await database.many(
    `SELECT id FROM policy_holdings WHERE household_id = ? AND status IN ('parsed', 'conflicts', 'ready') ORDER BY created_at, id LIMIT ?`,
    [householdId, MAX_HOLDINGS])).map(row => row.id);

  // First saved place of the viewer that carries a 6-digit pincode. Null when none.
  async function pincodeOf({ householdId, adultId }) {
    const places = await userDataRepository.listPlaces({ householdId, adultId });
    for (const place of places) {
      const candidate = place.address?.pincode;
      if (typeof candidate === 'string' && PINCODE.test(candidate)) return candidate;
    }
    return null;
  }

  // Closed `condition` enum values from health_context records. The free-text note is never read; withheld record types are ignored.
  async function healthConditionsOf({ householdId, adultId }) {
    const { records, truncated } = await personRecordRepository.list({ householdId, adultId, type: null });
    const out = [];
    for (const record of records) {
      if (record.type !== 'health_context') continue;
      for (const entry of record.data?.conditions ?? []) {
        if (record.memberId && typeof entry?.condition === 'string') out.push({ memberId: record.memberId, condition: entry.condition });
      }
    }
    return { conditions: out, truncated: truncated === true };
  }

  // Everything the composer needs for one readable holding, in the composer's input shape. A missing source stays null or [].
  async function gatherHolding({ holding, householdId, adultId, declared, disputeFacts }) {
    const [factsView, conflictsView, names, policy, covered] = await Promise.all([
      holdings.facts({ holding }),
      holdings.conflicts({ holding }),
      holdingRepository.confirmedNames({ householdId, holdings: [holding] }),
      repository.policyOf({ householdId, policyId: holding.policyId }),
      repository.members({ householdId, policyId: holding.policyId }),
    ]);
    const uin = holding.policyProfileId ? await holdingRepository.confirmedUin({ householdId, policyProfileId: holding.policyProfileId }) : null;
    const payments = await premiums.listPayments({ householdId, adultId, holdingId: holding.id });
    const dues = await premiums.listDues({ householdId, adultId, holdingId: holding.id });
    const insurerId = await networkHospitals.insurerOf(holding);

    // The page that backs a fact is the source that decided its value, else the first source that has a page.
    const sourcesByKind = new Map();
    const facts = factsView.facts.map(fact => {
      const decided = fact.sources.find(source => (fact.sourceIds ?? []).includes(source.id)) ?? fact.sources.find(source => source.page || source.reference) ?? null;
      const page = decided?.page?.pageNumber ?? decided?.reference?.pageNumber ?? null;
      for (const source of fact.sources) {
        const kind = source.page?.documentKind;
        if (!kind || !Number.isInteger(source.page.pageNumber)) continue;
        sourcesByKind.set(kind, new Set([...(sourcesByKind.get(kind) ?? []), source.page.pageNumber]));
      }
      return {
        id: fact.sourceIds?.[0] ?? `${holding.id}.${fact.factKey}`, key: fact.factKey, valueType: fact.valueType, value: fact.value,
        status: fact.status, sourceTier: fact.sourceTier, page, source: fact.sourceTier === 'ida_wording' ? 'insurer' : 'own_pdf',
      };
    });

    const factValue = key => facts.find(fact => fact.key === key && fact.status !== 'unknown')?.value ?? null;
    const str = value => (typeof value === 'string' ? value : null);

    return {
      id: holding.id, createdAt: holding.createdAt, unreadable: false, insurerId,
      insurerName: names.get(holding.id)?.insurerName ?? null, productName: names.get(holding.id)?.productName ?? null,
      uin, policyNumber: policy?.policyNumberMasked ?? null,
      // The period end comes from the holding's own facts (end_date or policy_period); none -> unknown. TPA is read by the composer from its fact.
      periodStartIso: str(factValue('start_date')?.iso) ?? str(factValue('policy_period')?.startIso),
      periodEndIso: str(factValue('end_date')?.iso) ?? str(factValue('policy_period')?.endIso),
      status: holding.status,
      facts,
      conflicts: conflictsView.conflicts.filter(item => item.resolution === 'pending').map(item => ({ id: item.id, key: item.factKey, reason: item.reason, status: 'open', memberId: null })),
      digestLines: [],
      // `state` is null for the fallback "every household member" rows: those are not people covered by this policy.
      members: covered.filter(member => member.state !== null).map(member => ({
        // The listed labels this person says do not apply (RM2.4): joined here, printed by the composer.
        disputedConditions: (member.conditions ?? []).filter(label => isDisputedLabel(label, disputesByMember(disputeFacts, { holdingId: holding.id }).get(member.id)?.ids)),
        memberId: member.id, relationship: member.relationship ?? 'member', memberKind: member.kind === 'dependent' ? 'dependent' : 'policyholder',
        statedAge: null, dobIso: null, ageBand: member.ageBand ?? null,
        // From holding_members (T2.3): the name and listed conditions are opened in the repository; compose prints them, `confirmed` false = as printed, not yet checked.
        name: member.name ?? null, listedConditions: member.conditions ?? null, page: member.page ?? null, confirmed: member.confirmed !== false,
      })),
      declarations: declared.filter(item => item.holdingId === holding.id || item.holdingId === null).map(item => ({
        // A household-wide declaration (no holding) shows under every holding, so its line id carries the holding to stay unique.
        id: item.holdingId === null ? `${item.id}.${holding.id}` : item.id, memberId: item.memberId,
        // The label is the owner's own text; lower-cased with underscores so a label equal to a condition enum compares equal.
        condition: String(item.label ?? '').trim().toLowerCase().replace(/\s+/g, '_'),
        kind: item.kind, label: String(item.label ?? '').replace(/\s+/g, ' ').trim(),
      })),
      payments: payments.map(item => ({ id: item.id, amountMinor: item.amountPaise, paidIso: isoDay(item.paidOn) })),
      dues: dues.map(item => ({ id: item.id, amountMinor: item.amountPaise, dueIso: isoDay(item.dueOn), status: item.state })),
      hospitals: null,
      sources: [...sourcesByKind].map(([kind, pages]) => ({ kind, pages: [...pages].sort((a, b) => a - b) })),
      digestBuiltAt: null, fssVersionId: null,
    };
  }

  return Object.freeze({
    /** The composed Household Cover Memory for the household the owner `adultId` owns. */
    async build({ householdId, adultId }) {
      requireEnabled();
      await requireOwner({ householdId, adultId });

      const holdingIds = await holdingIdsOf(householdId);
      const declarationList = holdingIds.length > 0 ? await declarations.list({ householdId, adultId }) : { declarations: [], truncated: false };
      const declared = declarationList.declarations;
      const rows = [];
      const { facts: disputeFacts } = holdingIds.length > 0 ? await memoryFacts.listCurrent({ householdId, adultId, factKeys: [DISPUTE_FACT_KEY], tier: 'user_declaration' }) : { facts: [] };
      for (const holdingId of holdingIds) {
        const holding = await holdingRepository.getHolding({ householdId, holdingId });
        if (!holding) continue;
        const readable = await holdingRepository.readableDocuments({ householdId, documentIds: [holding.documentId] });
        if (!readable.has(holding.documentId)) { rows.push({ id: holding.id, createdAt: holding.createdAt, unreadable: true }); continue; }
        rows.push(await gatherHolding({ holding, householdId, adultId, declared, disputeFacts }));
      }
      const readableRows = rows.filter(row => !row.unreadable);

      // Digest lines of the readable holdings only, grouped by holding. readForMemory also says why a holding's digest is not shown
      // (its state, linked version and build day); a fake with readFor only still builds, with no state.
      const digestRequest = { householdId, adultId, holdingIds: readableRows.map(row => row.id), maxHoldings: MAX_HOLDINGS };
      const digest = readableRows.length === 0 ? { lines: [], byHolding: {} }
        : typeof policyDigests.readForMemory === 'function'
          ? await policyDigests.readForMemory(digestRequest)
          : { lines: (await policyDigests.readFor(digestRequest))?.lines ?? [], byHolding: {} };
      for (const line of digest.lines) {
        rows.find(row => row.id === line.holdingId)?.digestLines.push({
          id: line.id, section: line.section, topic: line.topic ?? null, source: line.source ?? null, quote: line.quote ?? null,
          text: line.statement, page: line.page ?? null, status: line.status,
        });
      }
      // Provenance for the Sources section: the real insurer version and the build day (YYYY-MM-DD), never a hardcoded null.
      for (const row of readableRows) {
        const state = digest.byHolding?.[row.id];
        row.digestState = state?.state ?? null;
        row.fssVersionId = state?.fssVersionId ?? null;
        row.digestBuiltAt = state?.builtAt instanceof Date ? state.builtAt.toISOString().slice(0, 10) : (typeof state?.builtAt === 'string' ? state.builtAt.slice(0, 10) : null);
      }

      // Insurer reference data once per insurer: a second policy of the same insurer costs no second lookup.
      const contacts = {};
      const hospitalsByInsurer = new Map();
      const pincode = readableRows.some(row => row.insurerId) ? await pincodeOf({ householdId, adultId }) : null;
      for (const row of readableRows) {
        if (!row.insurerId) continue;
        if (!hospitalsByInsurer.has(row.insurerId)) {
          contacts[row.insurerId] = await insurerContacts.contactsFor(row.insurerId);
          const nearby = pincode ? (await hospitalRepository.byPincode({ pincode, insurerId: row.insurerId })).slice(0, NEARBY_MAX) : [];
          hospitalsByInsurer.set(row.insurerId, {
            cashlessCount: await hospitalRepository.countByInsurer({ insurerId: row.insurerId }),
            nearby: nearby.map(hospital => ({ name: hospital.name, city: hospital.city, cashless: hospital.cashless })),
          });
        }
        row.hospitals = hospitalsByInsurer.get(row.insurerId);
      }

      // Household members (policyId null = every member), for the "member on no policy" finding.
      const members = (await repository.members({ householdId, policyId: null })).map(member => ({
        id: member.id, relationship: member.relationship ?? 'member', memberKind: member.kind === 'dependent' ? 'dependent' : 'policyholder', dobIso: null, ageBand: member.ageBand ?? null,
      }));
      const { conditions: healthConditions, truncated: recordsTruncated } = await healthConditionsOf({ householdId, adultId });
      // A capped list may hide the declaration or record that settles a finding; saying nothing is safer than a false alarm.
      const conditionCheck = declarationList.truncated !== true && !recordsTruncated;

      // `contacts` rides along so chat can resolve a cited contact line to its value only through the answer guard (C10).
      return { ...compose({ householdId, holdings: rows, members, contacts, healthConditions, conditionCheck, clock }), contacts };
    },
  });
}
