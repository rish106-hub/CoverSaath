// Closed-reason consistency findings for the Household Cover Memory (ADR 0041 D5). Pure code, no model, no I/O.
// Reasons: (a) an open own_vs_declaration conflict, (b) a condition in the member's health notes that the policy's declarations do not
// list, (c) a household member on no policy, (d) one person with different stated ages on two policies.
// Why code-only: the wording is fixed and neutral so no finding reads as a legal or underwriting verdict.
// FOR LEGAL REVIEW: every finding text below, including the health-notes finding (reason b, on by owner decision 2026-11-26).
// Reason b compares the closed `condition` enum values only. A free-text note is never an input here, and the caller must pass
// no withheld health record.

export const CONSISTENCY_REASONS = Object.freeze(['own_vs_declaration', 'condition_not_declared', 'member_not_on_policy', 'stated_age_differs']);

const letter = index => {
  let n = index;
  let out = '';
  do { out = String.fromCharCode(65 + (n % 26)) + out; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return out;
};

/** Map holding id -> "Policy A", "Policy B", ... in createdAt order (id breaks ties). */
export function policyTagsOf(holdings) {
  const ordered = [...holdings].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
  return new Map(ordered.map((holding, index) => [holding.id, `Policy ${letter(index)}`]));
}

const words = value => String(value ?? '').replace(/_/g, ' ');

const CONDITION_KINDS = Object.freeze(['pre_existing_disease', 'prior_condition']);

// Owners write free text ("Diabetes type 2", "High BP"); the health enum is closed. Stems are matched at the start of a word.
export const CONDITION_SYNONYMS = Object.freeze({
  diabetes: Object.freeze(['diabet', 'sugar', 'dm', 't2dm', 'mellitus']),
  hypertension: Object.freeze(['hypertens', 'bp', 'htn', 'pressure']),
  asthma: Object.freeze(['asthma', 'wheez']),
  heart_disease: Object.freeze(['heart', 'cardiac', 'coronary', 'cad', 'angina']),
  thyroid: Object.freeze(['thyroid', 'hypothyroid', 'hyperthyroid']),
  kidney: Object.freeze(['kidney', 'renal', 'ckd']),
  cancer_history: Object.freeze(['cancer', 'tumour', 'tumor', 'carcinoma', 'oncolog']),
  mental_health: Object.freeze(['mental', 'depress', 'anxiety', 'bipolar', 'psychiat']),
});

function declarationMatches(declared, healthCondition) {
  if (declared === healthCondition) return true;
  const stems = CONDITION_SYNONYMS[healthCondition] ?? [];
  return String(declared ?? '').toLowerCase().split('_').some(token => token && stems.some(stem => token.startsWith(stem)));
}

export function findInconsistencies({ holdings = [], members = [], healthConditions = [] } = {}) {
  const tags = policyTagsOf(holdings);
  const readable = holdings.filter(holding => !holding.unreadable);
  const ordered = [...tags.keys()].map(id => readable.find(holding => holding.id === id)).filter(Boolean);
  const relationshipOf = memberId => {
    const found = members.find(member => member.id === memberId) ?? readable.flatMap(holding => holding.members ?? []).find(member => member.memberId === memberId);
    return found?.relationship ? words(found.relationship) : 'a family member';
  };
  const findings = [];

  // (a)
  for (const holding of ordered) {
    for (const conflict of holding.conflicts ?? []) {
      if (conflict.reason !== 'own_vs_declaration') continue;
      if (conflict.status && conflict.status !== 'open') continue;
      findings.push({
        reason: 'own_vs_declaration', memberId: conflict.memberId ?? null, policy: tags.get(holding.id),
        text: `${tags.get(holding.id)}: what you declared for ${words(conflict.key)} differs from what the policy document says. Choose which is right.`,
      });
    }
  }

  // (b) closed health enum vs the owner's declared condition labels. Matching is by synonym stem, never by a note. Enum 'other' has no
  // meaning to compare, and a declaration of another kind (nominee, habit) is not a condition, so neither can raise or clear a finding.
  for (const { memberId, condition } of healthConditions) {
    if (condition === 'other') continue;
    for (const holding of ordered) {
      if (!(holding.members ?? []).some(member => member.memberId === memberId)) continue;
      const declared = (holding.declarations ?? []).some(declaration => declaration.memberId === memberId
        && (declaration.kind === undefined || CONDITION_KINDS.includes(declaration.kind)) && declarationMatches(declaration.condition, condition));
      if (declared) continue;
      findings.push({
        reason: 'condition_not_declared', memberId, policy: tags.get(holding.id),
        text: `${words(condition)} (${relationshipOf(memberId)}) is in your health notes but not in ${tags.get(holding.id)}'s declared conditions. Add it to the declaration or remove it from your notes.`,
      });
    }
  }

  // (c) Skipped when a policy is hidden or absent: a member may be on it, and a wrong finding is worse than none.
  if (readable.length > 0 && readable.length === holdings.length) {
    const onPolicy = new Set(readable.flatMap(holding => (holding.members ?? []).map(member => member.memberId)));
    for (const member of members) {
      if (onPolicy.has(member.id)) continue;
      findings.push({
        reason: 'member_not_on_policy', memberId: member.id, policy: null,
        text: `Your ${words(member.relationship)} is in your household but on none of your policies. Add them to a policy or mark them not covered.`,
      });
    }
  }

  // (d)
  const agesByMember = new Map();
  for (const holding of ordered) {
    for (const member of holding.members ?? []) {
      if (!Number.isInteger(member.statedAge)) continue;
      const seen = agesByMember.get(member.memberId) ?? [];
      seen.push({ tag: tags.get(holding.id), age: member.statedAge });
      agesByMember.set(member.memberId, seen);
    }
  }
  for (const [memberId, seen] of agesByMember) {
    if (new Set(seen.map(entry => entry.age)).size < 2) continue;
    findings.push({
      reason: 'stated_age_differs', memberId, policy: seen.map(entry => entry.tag).join(', '),
      text: `Your ${relationshipOf(memberId)} has different stated ages on your policies (${seen.map(entry => `${entry.tag}: ${entry.age}`).join(', ')}). Correct the age on the policy that has it wrong.`,
    });
  }
  return findings;
}
