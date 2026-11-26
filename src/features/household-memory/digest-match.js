// Matcher between one insurer-wording digest line and the policy fact of the same topic, for the Household Cover Memory composer.
// It exists so that a digest line which repeats a fact line is hidden (one copay line, not two) and a digest line whose number
// differs from the fact is shown as a cited clash ("Check with the insurer."). Pure: no I/O, no backend import. Equality runs on the
// canonical-number engine of the chat answer guard, so "36 months" equals "1095 days" and "Rs 5,00,000" equals 50,000,000 paise.
import { extractNumbers, isGrounded, toCanonicalValues } from '../chat-answer-guard/number-normaliser.js';
import { getPolicyFactKey } from '../../contracts/policy-facts.js';

export const DIGEST_TOPIC_FACT_KEY = Object.freeze({
  sum_insured: 'sum_insured', room_rent_limit: 'room_rent_limit', icu_limit: 'icu_limit', copay: 'copay_percent', zone_copay: 'copay_zone_percent',
  deductible: 'deductible', initial_waiting: 'waiting_initial', ped_waiting: 'waiting_ped', maternity_waiting: 'waiting_maternity',
  pre_hosp: 'pre_hospitalisation_days', post_hosp: 'post_hospitalisation_days', grace_period: 'grace_period', free_look: 'free_look_period',
  intimation_timeline: 'claim_intimation_window', document_timeline: 'claim_submission_deadline', ambulance: 'ambulance_limit',
});

// A qualifier means the digest line carries a condition the fact line does not, so an agreeing number must not hide the line.
export const DIGEST_QUALIFIER = /\b(except|unless|other than|provided that|subject to|excluding|only if|but not)\b/i;

/** Canonical numbers of one fact value; types without a comparable number give an empty list. */
export function factCanonical(fact) {
  const value = fact?.value;
  if (fact?.valueType === 'money' && Number.isFinite(value?.amountMinor)) return [{ kind: 'money', value: value.amountMinor }];
  if (fact?.valueType === 'duration' && Number.isFinite(value?.days)) return toCanonicalValues([{ kind: 'duration', days: value.days }]);
  if (fact?.valueType === 'percent' && Number.isFinite(value?.bp)) return [{ kind: 'percent_bps', value: value.bp }];
  return [];
}

const FAMILY = Object.freeze({ money: 'money', duration_days: 'duration', duration_months: 'duration', percent_bps: 'percent' });
const familyOf = number => FAMILY[number?.kind] ?? null;

/** @returns {{ verdict: 'agree'|'clash'|'none', fact: object|null }} */
export function matchDigestToFact({ digest, facts }) {
  const none = { verdict: 'none', fact: null };
  const key = DIGEST_TOPIC_FACT_KEY[digest?.topic];
  if (!key) return none;
  const fact = (facts ?? []).find(candidate => candidate.key === key && candidate.status !== 'unknown' && candidate.status !== 'conflicting');
  if (!fact) return none;
  const f = factCanonical(fact);
  const q = toCanonicalValues(extractNumbers(typeof digest.quote === 'string' ? digest.quote : digest.text));
  if (f.length === 0 || q.length === 0) return none;
  if (f.some(number => isGrounded(number, q))) {
    return DIGEST_QUALIFIER.test(`${digest.text ?? ''} ${digest.quote ?? ''}`) ? none : { verdict: 'agree', fact };
  }
  // Only a product term can clash: a personal value (a sum insured the owner chose) differs from plan options without being wrong.
  const family = familyOf(f[0]);
  if (family && q.some(number => familyOf(number) === family) && getPolicyFactKey(key)?.factClass === 'product_term') return { verdict: 'clash', fact };
  return none;
}
