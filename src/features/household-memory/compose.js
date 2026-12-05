// Pure composer of the Household Cover Memory (ADR 0041): turns rows already gathered by the caller (all holdings of one household,
// their facts, digest lines, members, declarations, payments, dues, hospitals, insurer contacts, health-note conditions) into one
// markdown file of 14 fixed sections plus the same content as cited lines. It exists so that one curated, code-written view answers
// household questions without a model call. No I/O, no clock of its own (the caller passes `clock`), no log, no import from backend/.
//
// Every line is written here by code, tagged with its policy, a source label, a status and a fact class. Only `product_term` lines
// may ever go to a model (MODEL_ELIGIBLE_CLASSES). Contact values come only from the `contacts` input, never from fact or digest text:
// a fact or digest line that contains a phone number or e-mail is dropped, and any long digit run is masked.
// Line ids: fact:/digest:/decl:/pay:/due:/member:/contact:<row id>, hosp:<insurerId>. Header lines that rest on the holding row itself
// use `holding:<holdingId>.<part>` so that each cited id stays unique.
// FOR LEGAL REVIEW: the header notice, section titles, the fallback sentences and the consistency wording.

import { HOUSEHOLD_MEMORY_SECTIONS, HOUSEHOLD_MEMORY_VERSION } from '../../contracts/household-memory.js';
import { getPolicyFactKey } from '../../contracts/policy-facts.js';
import { formatFactValue } from '../insurance-rules/fact-format.js';
import { factSourceLabel } from '../insurance-rules/fact-source-label.js';
import { containsContactValue, pickInsurerContact } from '../chat-answer-guard/insurer-contact.js';
import { findInconsistencies, policyTagsOf } from './consistency.js';
import { buildDifferenceTable } from './differences.js';
import { isOpdWellnessText } from './benefits-lexicon.js';
import { matchDigestToFact } from './digest-match.js';

// The shape of the identity line below ("Insurer: X. Product: Y. UIN: Z. ..."). Chat v1 recognises a stored assistant turn by it: the line holds the
// opened sealed plan name and the UIN, so such a turn is replaced by a stub before it goes to a model (#263).
export const IDENTITY_LINE_SHAPE = /\bInsurer: [^\n]*\. Product: [^\n]*\. UIN: /;

/** Last 4 characters only; everything before them becomes X. Null or too short: unknown. */
export function maskPolicyNumber(value) {
  if (typeof value !== 'string') return null;
  const compact = value.replace(/\s+/g, '');
  if (compact.length < 4) return null;
  return `${'X'.repeat(Math.min(compact.length - 4, 12))}${compact.slice(-4)}`;
}

export const OPD_EMPTY_TEXT = "Not stated in your documents or the insurer's wording. [unknown]";
export const TPA_MISSING_TEXT = 'Not stated in your documents';
// FOR LEGAL REVIEW: shown when no insurer contact passes isValidContact.
export const CONTACT_FALLBACK_TEXT = 'Use the helpline printed on your policy schedule [unknown]';
export const WITHDRAWN_TEXT = 'Not shown: consent withdrawn';
// FOR LEGAL REVIEW: clash and digest-state wording
export const DIGEST_STATE_TEXT = Object.freeze({
  no_reference: "Insurer wording summary: not available, this policy is not linked to the insurer's published wording.",
  not_built: 'Insurer wording summary: not built yet.',
  build_failed: 'Insurer wording summary: the last build did not finish.',
  stale_reference: "Insurer wording summary: hidden, the insurer's published wording has a newer version than the one summarised.",
  document_unreadable: 'Insurer wording summary: hidden, a document it was built from can no longer be read.',
  no_lines: 'Insurer wording summary: built, but no line passed the checks.',
});
export const CLASH_TAIL = 'Choose the right one.';
// FOR LEGAL REVIEW: printed after a schedule-listed condition the person says does not apply (RM2.4); such a label is never shown as a plain condition.
export const DISPUTED_LABEL_SUFFIX = '(listed in the schedule; you said it does not apply)';
const FACT_WHO = Object.freeze({ own_pdf: 'your policy document', insurer_wording: "the insurer's wording", reference: "the insurer's published terms", 'owner statement': 'your own entry' });
const NOTHING_TEXT = 'Nothing recorded for this section.';
const HOSPITALS_NEARBY_MAX = 5;

const DIGEST_SECTION_TO_MEMORY = Object.freeze({
  plan: 'cover_limits', room_icu: 'cover_limits', copay: 'cover_limits', sublimits: 'cover_limits', day_care: 'cover_limits',
  pre_post: 'cover_limits', bonus_restore: 'cover_limits', renewal: 'cover_limits', cancellation: 'cover_limits',
  waiting: 'waiting_periods', exclusions: 'exclusions_terms', definitions: 'exclusions_terms',
  other_benefits: 'opd_wellness', optional_covers: 'opd_wellness', claims: 'claims_network',
});

// Registry group -> section. Keys shown in the Policies section are routed there by key, not by group.
const SECTION_OF_FACT_GROUP = Object.freeze({
  waiting: 'waiting_periods', exclusions: 'exclusions_terms', claims: 'claims_network', network: 'claims_network',
  premium: 'premiums_renewals', payment: 'premiums_renewals', members: 'people',
});
const POLICIES_SECTION_KEYS = new Set(['sum_insured', 'premium_total', 'renewal_date']);
const PERIOD_FACT_KEYS = Object.freeze(['start_date', 'end_date', 'policy_period']);
const CONDITION_KINDS = Object.freeze(['pre_existing_disease', 'prior_condition']);
const SKIPPED_FACT_GROUPS = new Set(['seller']); // agent names and codes are not part of the household file

const clean = text => String(text ?? '').replace(/\s+/g, ' ').replace(/[[\]^]/g, '').replace(/\d{10,}/g, '[number removed]').trim();
const words = value => clean(value).replace(/_/g, ' ');
const humanKey = key => { if (key === 'tpa_name') return 'TPA'; const text = words(key); return text.charAt(0).toUpperCase() + text.slice(1); };
const inr = amountMinor => formatFactValue('money', { amountMinor });
const day = iso => (typeof iso === 'string' ? iso.slice(0, 10) : null);

function sourceOfFact(fact) {
  if (fact.sourceTier === 'user_declaration') return 'owner statement';
  if (fact.sourceTier === 'ida_wording') return fact.status === 'reviewed_reference' ? 'reference' : 'insurer_wording';
  return 'own_pdf';
}

function factClassOfFact(fact) {
  const entry = getPolicyFactKey(fact.key);
  if (entry && (entry.group === 'premium' || entry.group === 'payment')) return 'premium';
  return entry?.factClass === 'product_term' ? 'product_term' : 'personal_value';
}

function ageOf(member, now) {
  if (Number.isInteger(member.statedAge)) return `age ${member.statedAge}`;
  const dob = typeof member.dobIso === 'string' ? new Date(`${member.dobIso.slice(0, 10)}T00:00:00Z`) : null;
  if (dob && !Number.isNaN(dob.getTime())) {
    let years = now.getUTCFullYear() - dob.getUTCFullYear();
    const birthdayPassed = now.getUTCMonth() > dob.getUTCMonth() || (now.getUTCMonth() === dob.getUTCMonth() && now.getUTCDate() >= dob.getUTCDate());
    if (!birthdayPassed) years -= 1;
    if (years >= 0 && years < 130) return `age ${years}`;
  }
  if (member.ageBand) return `age band ${clean(member.ageBand)}`;
  return 'age not stated';
}

// Renewal precedence: renewal_date fact > period end + 1 day > earliest open due.
function renewalOf(holding) {
  const fact = (holding.facts ?? []).find(candidate => candidate.key === 'renewal_date' && candidate.status !== 'unknown');
  const factIso = fact ? formatFactValue(fact.valueType, fact.value) : null;
  if (factIso) return { iso: day(factIso), fact };
  if (typeof holding.periodEndIso === 'string') {
    const end = new Date(`${holding.periodEndIso.slice(0, 10)}T00:00:00Z`);
    // The end fact keeps its own status and source: a value read from the document must not read as an owner statement.
    const endFact = (holding.facts ?? []).find(candidate => candidate.key === 'end_date' && candidate.status !== 'unknown')
      ?? (holding.facts ?? []).find(candidate => candidate.key === 'policy_period' && candidate.status !== 'unknown') ?? null;
    if (!Number.isNaN(end.getTime())) return { iso: new Date(end.getTime() + 86_400_000).toISOString().slice(0, 10), derived: 'period', endFact };
  }
  const due = (holding.dues ?? []).filter(item => item.status !== 'paid' && item.status !== 'cancelled' && day(item.dueIso)).sort((a, b) => day(a.dueIso).localeCompare(day(b.dueIso)))[0];
  if (due) return { iso: day(due.dueIso), due };
  return null;
}

export function compose({ householdId, holdings = [], members = [], contacts = {}, healthConditions = [], conditionCheck = true, clock = () => new Date() } = {}) {
  const now = new Date(clock());
  const tags = policyTagsOf(holdings);
  const ordered = [...tags.keys()].map(id => holdings.find(holding => holding.id === id));
  const readable = ordered.filter(holding => !holding.unreadable);
  const findings = findInconsistencies({ holdings, members, healthConditions: conditionCheck ? healthConditions : [] });

  const bucket = new Map(HOUSEHOLD_MEMORY_SECTIONS.map(section => [section.key, { md: [], lines: [] }]));
  const plain = (key, text) => bucket.get(key).md.push(`- ${text}`);
  const cited = (key, { holding, tag, statement, status, factClass, source, page = null, id, label }) => {
    const resolvedLabel = label === undefined ? factSourceLabel({ sourceTier: source === 'insurer_wording' ? 'ida_wording' : null, status }) : label;
    const text = `- [${tag ?? tags.get(holding.id)}] ${statement}${resolvedLabel ? ` (${resolvedLabel})` : ''} [${source}${page ? `, p.${page}` : ''}] ^${id}`;
    const line = { id, policy: tag ?? tags.get(holding.id), source, page: page ?? null, status, factClass };
    bucket.get(key).md.push(text);
    bucket.get(key).lines.push(line);
  };
  const factLine = (key, holding, fact) => {
    const value = fact.status === 'unknown' ? null : formatFactValue(fact.valueType, fact.value);
    if (value === null || containsContactValue(String(value))) return false;
    cited(key, {
      holding, statement: `${humanKey(fact.key)}: ${clean(value)}`, status: fact.status, factClass: factClassOfFact(fact),
      source: sourceOfFact(fact), page: fact.page, id: `fact:${fact.id}`, label: factSourceLabel({ sourceTier: fact.sourceTier, status: fact.status }),
    });
    return true;
  };

  let clashCount = 0;

  // ---- per holding content ----
  for (const holding of ordered) {
    const tag = tags.get(holding.id);
    if (holding.unreadable) {
      cited('policies', { holding, statement: WITHDRAWN_TEXT, status: 'unknown', factClass: 'personal_value', source: 'owner statement', id: `holding:${holding.id}.withdrawn`, label: null });
      continue;
    }
    const facts = holding.facts ?? [];
    const tpaFact = facts.find(candidate => candidate.key === 'tpa_name' && candidate.status !== 'unknown') ?? null;
    const identity = [
      `Insurer: ${holding.insurerName ? clean(holding.insurerName) : 'not stated'}`,
      `Product: ${holding.productName ? clean(holding.productName) : 'not stated'}`,
      `UIN: ${holding.uin ? clean(holding.uin) : 'not stated'}`,
      `Policy number: ${maskPolicyNumber(holding.policyNumber) ?? 'not stated'}`,
      `Status: ${words(holding.status) || 'not stated'}`,
    ].join('. ');
    cited('policies', { holding, statement: identity, status: 'user_confirmed', factClass: 'personal_value', source: 'owner statement', id: `holding:${holding.id}.identity` });
    for (const key of PERIOD_FACT_KEYS) {
      const periodFact = facts.find(candidate => candidate.key === key && candidate.status !== 'unknown');
      if (periodFact) factLine('policies', holding, periodFact);
    }

    const renewal = renewalOf(holding);
    if (renewal?.fact) factLine('policies', holding, renewal.fact);
    else if (renewal?.due) cited('policies', { holding, statement: `Renewal date: ${renewal.iso}`, status: 'user_confirmed', factClass: 'personal_value', source: 'owner statement', id: `due:${renewal.due.id}` });
    else if (renewal) cited('policies', { holding, statement: `Renewal date: ${renewal.iso}`, status: renewal.endFact?.status === 'conflicting' ? 'conflicting' : 'extracted_unverified', factClass: 'personal_value', source: renewal.endFact ? sourceOfFact(renewal.endFact) : 'own_pdf', page: renewal.endFact?.page ?? null, id: `holding:${holding.id}.renewal`, label: 'worked out from the policy end date' });
    else plain('policies', `[${tag}] Renewal date: not stated [unknown]`);

    for (const key of ['sum_insured', 'premium_total']) {
      const fact = facts.find(candidate => candidate.key === key);
      if (!fact || !factLine('policies', holding, fact)) plain('policies', `[${tag}] ${humanKey(key)}: not stated [unknown]`);
    }
    if (!tpaFact || !factLine('policies', holding, tpaFact)) plain('policies', `[${tag}] TPA: ${TPA_MISSING_TEXT}`);

    // Facts into their sections.
    for (const fact of facts) {
      const entry = getPolicyFactKey(fact.key);
      if (POLICIES_SECTION_KEYS.has(fact.key) || fact.key === 'renewal_date' || fact.key === 'tpa_name' || PERIOD_FACT_KEYS.includes(fact.key)) continue;
      if (entry && SKIPPED_FACT_GROUPS.has(entry.group)) continue;
      if (fact.status === 'unknown') { plain('open_questions', `[${tag}] ${humanKey(fact.key)} is not stated in your documents or the insurer's wording. [unknown]`); continue; }
      const target = (entry && SECTION_OF_FACT_GROUP[entry.group]) ?? 'cover_limits';
      factLine(target === 'cover_limits' && entry?.group === 'dates' && fact.key === 'grace_period' ? 'premiums_renewals' : target, holding, fact);
    }

    // Digest lines (product terms the model read and code quote-verified).
    for (const digest of holding.digestLines ?? []) {
      const text = clean(digest.text);
      if (!text || containsContactValue(String(digest.text ?? ''))) continue;
      const target = DIGEST_SECTION_TO_MEMORY[digest.section];
      const digestSource = digest.source === 'own_pdf' ? 'own_pdf' : 'insurer_wording';
      const common = { holding, statement: text, status: digest.status, factClass: 'product_term', source: digestSource, page: digest.page ?? null, id: `digest:${digest.id}` };
      if (digestSource === 'own_pdf') common.label = factSourceLabel({ sourceTier: 'own_pdf', status: digest.status });
      const match = matchDigestToFact({ digest, facts });
      if (match.verdict === 'agree') continue;
      if (match.verdict === 'clash') {
        // FOR LEGAL REVIEW: clash sentence wording
        cited('open_questions', {
          ...common, status: 'conflicting', label: null,
          statement: `${humanKey(match.fact.key)}: ${FACT_WHO[sourceOfFact(match.fact)]} says ${clean(formatFactValue(match.fact.valueType, match.fact.value))}; ${digestSource === 'own_pdf' ? 'another page of your policy document' : "the insurer's wording"} says "${text.replace(/[.\s]+$/, '')}". ${CLASH_TAIL}`,
        });
        clashCount++;
        continue;
      }
      if (target) cited(target, common);
      if (target !== 'opd_wellness' && isOpdWellnessText(text)) cited('opd_wellness', common);
      if (digest.status === 'unknown') plain('open_questions', `[${tag}] ${text} [unknown]`);
    }

    // People.
    for (const member of holding.members ?? []) {
      // FOR LEGAL REVIEW: the name, "unconfirmed", "conditions" and "page" wording of the people line. Name, listed conditions and page come from
      // the holding's own members (holding_members); conditions also include what the owner declared for this member. Built here, by code.
      const nameWords = typeof member.name === 'string' && member.name.trim() ? ` (${words(member.name)})` : '';
      const declaredLabels = (holding.declarations ?? []).filter(item => item.memberId === member.memberId && item.label && (CONDITION_KINDS.includes(item.kind) || item.kind === undefined) && !containsContactValue(String(item.label))).map(item => words(item.label));
      // `disputedConditions` are the listed labels the person disputes (joined by the service); the composer only prints them.
      const disputedWords = new Set((member.disputedConditions ?? []).map(words));
      const listedWords = (member.listedConditions ?? []).map(words).map(label => (disputedWords.has(label) ? `${label} ${DISPUTED_LABEL_SUFFIX}` : label));
      const conditionWords = [...new Set([...listedWords, ...declaredLabels].filter(Boolean))];
      const pageWords = Number.isInteger(member.page) ? `, read from page ${member.page}` : '';
      cited('people', {
        holding, statement: `${humanKey(member.relationship)}${nameWords}${member.memberKind === 'dependent' ? ' (dependent)' : ''}, ${ageOf(member, now)}${member.confirmed === false ? ', unconfirmed' : ''}${conditionWords.length ? `, conditions: ${conditionWords.join('; ')}` : ''}${pageWords}`,
        // A row the owner has not confirmed is a reading of the schedule, not an owner statement.
        status: member.confirmed === false ? 'extracted_unverified' : 'user_confirmed', factClass: 'personal_value',
        source: member.confirmed === false ? 'own_pdf' : 'owner statement', page: member.confirmed === false ? member.page ?? null : null, id: `member:${member.memberId}`,
      });
    }

    // Premiums and renewals.
    for (const payment of holding.payments ?? []) {
      const amount = Number.isSafeInteger(payment.amountMinor) ? inr(payment.amountMinor) : null;
      cited('premiums_renewals', { holding, statement: `Premium paid: ${amount ?? 'amount not stated'} on ${day(payment.paidIso) ?? 'a date not stated'}`, status: 'user_confirmed', factClass: 'premium', source: 'owner statement', id: `pay:${payment.id}` });
    }
    for (const due of holding.dues ?? []) {
      const amount = Number.isSafeInteger(due.amountMinor) ? inr(due.amountMinor) : null;
      cited('premiums_renewals', { holding, statement: `Premium due: ${amount ?? 'amount not stated'} on ${day(due.dueIso) ?? 'a date not stated'} (${words(due.status) || 'status not stated'})`, status: 'user_confirmed', factClass: 'premium', source: 'owner statement', id: `due:${due.id}` });
    }
    const premiumFact = facts.find(candidate => candidate.key === 'premium_total' && candidate.status !== 'unknown');
    const paid = (holding.payments ?? []).filter(payment => Number.isSafeInteger(payment.amountMinor));
    const premiumAmount = premiumFact?.value?.amountMinor;
    if (premiumFact && Number.isSafeInteger(premiumAmount) && paid.length > 0) {
      const total = paid.reduce((sum, payment) => sum + payment.amountMinor, 0);
      if (total !== premiumAmount) plain('premiums_renewals', `[${tag}] Payments recorded add up to ${inr(total)}, which differs from the premium shown for the policy.`);
    }

    // Declarations.
    for (const declaration of holding.declarations ?? []) {
      const member = (holding.members ?? []).find(candidate => candidate.memberId === declaration.memberId);
      const isCondition = CONDITION_KINDS.includes(declaration.kind) || declaration.kind === undefined;
      const kindWords = isCondition ? 'condition' : words(declaration.kind);
      const label = declaration.label ?? declaration.condition;
      const shown = containsContactValue(String(label ?? '')) ? 'details hidden' : words(label);
      cited('declarations_consistency', { holding, statement: `Declared ${kindWords}: ${shown}${member ? ` (${words(member.relationship)})` : ''}`, status: 'user_confirmed', factClass: 'declaration', source: 'owner statement', id: `decl:${declaration.id}` });
    }

    // Open conflicts.
    for (const conflict of holding.conflicts ?? []) {
      plain('open_questions', `[${tag}] Two readings of ${words(conflict.key)} disagree (${words(conflict.reason)}). Choose the right one.`);
    }

    // TPA and hospitals.
    const tpaValue = tpaFact ? formatFactValue(tpaFact.valueType, tpaFact.value) : null;
    if (tpaValue && !containsContactValue(String(tpaValue))) plain('claims_network', `[${tag}] TPA: ${clean(tpaValue)}`);
    else plain('claims_network', `[${tag}] TPA: ${TPA_MISSING_TEXT}`);
    plain('claims_network', `[${tag}] Hospitals near a pincode: GET /api/v1/holdings/${clean(holding.id)}/hospitals?pincode=`);

    // Sources.
    const kinds = (holding.sources ?? []).map(source => `${words(source.kind)}${source.pages ? ` (pages ${[].concat(source.pages).join(', ')})` : ''}`);
    plain('sources', `[${tag}] Documents: ${kinds.length ? kinds.join('; ') : 'none recorded'}. Insurer reference version: ${holding.fssVersionId ? clean(holding.fssVersionId) : 'not stated'}. Digest built: ${day(holding.digestBuiltAt) ?? 'not stated'}.`);
    if (DIGEST_STATE_TEXT[holding.digestState]) plain('sources', `[${tag}] ${DIGEST_STATE_TEXT[holding.digestState]}`);
  }

  // ---- hospitals and contacts, once per insurer ----
  const byInsurer = new Map();
  for (const holding of readable) {
    const groupKey = holding.insurerId ?? `holding:${holding.id}`;
    if (!byInsurer.has(groupKey)) byInsurer.set(groupKey, []);
    byInsurer.get(groupKey).push(holding);
  }
  for (const group of byInsurer.values()) {
    const tagList = group.map(holding => tags.get(holding.id)).join(', ');
    const first = group[0];
    const hospitals = group.map(holding => holding.hospitals).find(Boolean);
    if (first.insurerId && hospitals && Number.isInteger(hospitals.cashlessCount)) {
      const nearby = (hospitals.nearby ?? []).slice(0, HOSPITALS_NEARBY_MAX).map(hospital => `${clean(hospital.name)}${hospital.city ? ` (${clean(hospital.city)})` : ''}`);
      cited('claims_network', {
        holding: first, tag: tagList, statement: `Cashless network hospitals: ${hospitals.cashlessCount}${nearby.length ? `. Near you: ${nearby.join('; ')}` : ''}`,
        status: 'reviewed_reference', factClass: 'location', source: 'reference', id: `hosp:${first.insurerId}`,
      });
    }
    const list = first.insurerId ? contacts?.[first.insurerId] ?? [] : [];
    const holder = pickInsurerContact(list, { use: 'holder' });
    const grievance = pickInsurerContact(list, { use: 'grievance' });
    const insurerLabel = first.insurerName ? clean(first.insurerName) : 'Insurer';
    for (const [contact, what] of [[holder, 'claims and service'], [grievance, 'grievance']]) {
      if (!contact) continue;
      cited('contacts', {
        holding: first, tag: tagList, statement: `${insurerLabel} ${what} ${contact.kind === 'phone' ? 'helpline' : 'e-mail'}: ${contact.value}`,
        status: 'reviewed_reference', factClass: 'contact', source: 'reference', id: `contact:${contact.id}`,
      });
    }
    if (!holder && !grievance) plain('contacts', `[${tagList}] ${CONTACT_FALLBACK_TEXT}`);
  }

  // ---- consistency, differences ----
  for (const finding of findings) plain('declarations_consistency', finding.text);
  const differences = buildDifferenceTable(readable.map(holding => ({ tag: tags.get(holding.id), facts: holding.facts ?? [], renewal: renewalOf(holding)?.iso ?? null })));
  if (differences.length) bucket.get('differences').md.push(...differences);
  else plain('differences', 'Fewer than two policies with values to compare.');

  // ---- empty fills ----
  if (bucket.get('opd_wellness').md.length === 0) plain('opd_wellness', OPD_EMPTY_TEXT);
  for (const key of ['people', 'premiums_renewals', 'cover_limits', 'waiting_periods', 'exclusions_terms', 'claims_network', 'contacts', 'declarations_consistency', 'open_questions', 'sources']) {
    if (bucket.get(key).md.length === 0) plain(key, NOTHING_TEXT);
  }

  // ---- at a glance (derived, so plain lines) ----
  const memberIds = new Set(readable.flatMap(holding => (holding.members ?? []).map(member => member.memberId)));
  const glance = bucket.get('at_a_glance');
  glance.md.push(`- Policies: ${readable.length}${holdings.length > readable.length ? ` (${holdings.length - readable.length} not shown)` : ''}`);
  glance.md.push(`- People covered: ${memberIds.size}`);
  for (const holding of readable) {
    const fact = (holding.facts ?? []).find(candidate => candidate.key === 'sum_insured' && candidate.status !== 'unknown');
    glance.md.push(`- [${tags.get(holding.id)}] Sum insured: ${(fact && formatFactValue(fact.valueType, fact.value)) ?? 'not stated'}`);
  }
  const todayIso = now.toISOString().slice(0, 10);
  const dates = readable.map(holding => ({ tag: tags.get(holding.id), iso: renewalOf(holding)?.iso })).filter(entry => entry.iso).sort((a, b) => a.iso.localeCompare(b.iso));
  const next = dates.find(entry => entry.iso >= todayIso);
  glance.md.push(`- Next renewal: ${next ? `${next.iso} (${next.tag})` : 'no upcoming renewal date stated'}`);
  const openIssues = readable.reduce((sum, holding) => sum + (holding.conflicts ?? []).length, 0) + clashCount + findings.filter(finding => finding.reason !== 'own_vs_declaration').length;
  glance.md.push(`- Open issues: ${openIssues}`);

  const sections = HOUSEHOLD_MEMORY_SECTIONS.map(({ key, title }) => {
    const { md, lines } = bucket.get(key);
    return { key, title, markdown: `## ${title}\n\n${md.join('\n')}\n`, lines };
  });
  const lines = sections.flatMap(section => section.lines);
  // FOR LEGAL REVIEW: header notice.
  const header = `# Household cover memory\n\nWritten by code from your own documents and the insurer's published wording. Generated ${todayIso}. Draft wording, for legal review.\n`;
  return {
    version: HOUSEHOLD_MEMORY_VERSION, householdId: householdId ?? null, generatedAt: now.toISOString(),
    markdown: `${header}\n${sections.map(section => section.markdown).join('\n')}`, sections, lines,
  };
}
