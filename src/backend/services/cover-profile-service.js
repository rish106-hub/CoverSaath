// Cover profile service: one owner-only, read-only view of every holding of a household (policy facts, setup step, insured people),
// so the app's cover profile page needs one call instead of one per holding. It exists to compose rows that already exist: facts are
// resolved by the holdings service (same slot rules as the dashboard), people by the setup service (same summary as the ready step).
// Nothing is stored, no model or provider is called and no job is queued, so there is no erasure path to add.
// Values are opened only for the owner's own response; nothing here is logged.
import { holdingsEnabled } from './holdings-flag.js';
import { insurerSlugFor } from '../../contracts/insurer-slugs.js';
import { CATALOGUE_V1 } from '../../features/question-planner/index.js';

export const COVER_PROFILE_VERSION = 'cover-profile/v1';
// The only facts the profile page shows, in display order.
export const COVER_PROFILE_FACT_KEYS = Object.freeze(['sum_insured', 'premium_total', 'start_date', 'end_date', 'renewal_date', 'seller_type', 'purchase_channel']);

const ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const coded = (code, message, statusCode) => Object.assign(new Error(message), { code, statusCode });
// Same 404 for a missing household, another household and a non-owner member, so the answer never confirms that a household exists.
const notFound = () => coded('HOLDING_NOT_FOUND', 'The household was not found.', 404);

export function createCoverProfileService({ households, policyHoldings, holdings, holdingSetup, env = process.env }) {
  for (const [name, dependency] of Object.entries({ households, policyHoldings, holdings, holdingSetup })) if (!dependency) throw new TypeError(`${name} is required.`);

  // An intake question exists for the key: read from the catalogue, never a hand list.
  const addable = factKey => CATALOGUE_V1.some(item => item.slot.factKey === factKey);

  return Object.freeze({
    enabled: () => holdingsEnabled(env),

    async build({ householdId, principal }) {
      if (!holdingsEnabled(env)) throw coded('HOLDINGS_DISABLED', 'Holdings are disabled.', 503);
      if (typeof householdId !== 'string' || !ID.test(householdId)) throw notFound();
      const roles = await households.listActiveRoles(householdId, principal.adultId);
      if (!roles.some(item => item.role === 'owner')) throw notFound();
      const list = await policyHoldings.list({ householdId, adultId: principal.adultId });
      const resolved = list.length === 0 ? new Map() : await holdings.coverProfileInputs({ householdId, holdings: list, factKeys: [...COVER_PROFILE_FACT_KEYS] });
      const items = [];
      for (const holding of list) {
        const inputs = resolved.get(holding.id);
        const setup = await holdingSetup.view({ holding, principal });
        items.push({
          holdingId: holding.id,
          status: holding.status,
          insurerName: inputs.insurerName,
          productName: inputs.productName,
          insurerSlug: insurerSlugFor(inputs.insurerName),
          setupStep: setup.step,
          facts: inputs.facts.map(fact => ({ ...fact, addable: addable(fact.factKey) })),
          people: await holdingSetup.peopleFor({ holding, principal }),
        });
      }
      return { version: COVER_PROFILE_VERSION, householdId, holdings: items };
    },
  });
}
