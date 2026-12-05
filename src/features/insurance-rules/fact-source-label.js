// How a fact is labelled for the person, by SOURCE TIER and STATUS together (ADR 0036 D7), never by status alone: an
// extracted_unverified row from the insurer tier (a model read the public wording, FSS has not reviewed it) must not be called
// "read from your policy document". Wording is DRAFT and FOR LEGAL REVIEW.

export const INSURER_UNCHECKED_LABEL = "From the insurer's wording, not checked";
// Chip of a fact served from an owner-reviewed insurer term (reviewed_product_terms, FS1 T4). FOR LEGAL REVIEW: user-facing wording.
export const INSURER_REVIEWED_LABEL = "From the insurer's published terms, reviewed";

const BY_TIER_STATUS = Object.freeze({
  'ida_wording|extracted_unverified': INSURER_UNCHECKED_LABEL,
  'ida_wording|reviewed_reference': "from the insurer's published terms",
  'own_pdf|extracted_unverified': 'read from your policy schedule, not yet confirmed by you',
  'user_declaration|user_confirmed': 'confirmed by you',
});
const BY_STATUS = Object.freeze({
  user_confirmed: 'confirmed by you',
  reviewed_reference: "from the insurer's published terms",
  extracted_unverified: 'read from your policy schedule, not yet confirmed by you',
});

/** The label of a fact for chat text: { sourceTier, status } -> phrase, or null when none applies. */
export const factSourceLabel = ({ sourceTier = null, status }) => BY_TIER_STATUS[`${sourceTier}|${status}`] ?? BY_STATUS[status] ?? null;

// Chat prose names where a value comes from and nothing more; the status words above ("not checked", "not yet confirmed by you") are shown
// as a label on the card source instead (ADR 0036 D7 addendum, ADR 0039 D9 addendum). FOR LEGAL REVIEW: user-facing wording.
const NAME_BY_STATUS = Object.freeze({
  user_confirmed: 'confirmed by you',
  reviewed_reference: "from the insurer's published terms",
});
const NAME_BY_TIER = Object.freeze({
  ida_wording: "from the insurer's wording",
  own_pdf: 'from your policy schedule',
});

/** The plain source of a fact for chat prose, with no status words: { sourceTier, status } -> phrase, or null when none applies. */
export const factSourceName = ({ sourceTier = null, status }) => NAME_BY_STATUS[status] ?? NAME_BY_TIER[sourceTier] ?? (status === 'extracted_unverified' ? 'from your policy schedule' : null);

// Card source chips (FOR LEGAL REVIEW). The insurer chip keeps the canonical "not checked" label: ADR 0036 D7 still shows it on every card
// that cites an unchecked insurer source, now on the source instead of in the answer prose.
export const OWN_UNCONFIRMED_CHIP = 'Read from your policy schedule, not yet confirmed by you';
export const NOT_CONFIRMED_CHIP = 'Not confirmed';
export const AS_PRINTED_CHIP = 'As printed';

/** The label the model is shown beside a fact it may cite. */
export const modelSlotSuffix = ({ sourceTier = null, status }) => {
  if (status !== 'extracted_unverified') return null;
  return sourceTier === 'ida_wording' ? `(${INSURER_UNCHECKED_LABEL})` : '(read from the policy document, not confirmed)';
};
