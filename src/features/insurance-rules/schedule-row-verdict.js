// Reads a printed "Label: Not Covered" row of the person's own policy schedule and returns a clause-verdict-shaped No for the asked topic.
// Why it exists (chat failure C05): the schedule prints "Cumulative Bonus: Not Covered", but the extractor stores nothing for it and the insurer's
// generic bonus wording ("10% or 25%") used to win with a Depends. The person's own printed row must beat generic wording.
// Why a closed, anchored reader: a No may only come from "label then value" in one whole cell, never from "the quote contains a token", and
// never when the same label also prints any other value (code does not pick between two readings of the person's own page).

// FOR LEGAL REVIEW: reason wording below is shown to the person as the basis of a No.
const TOPIC_LABELS = {
  // "Plus" is deliberately not mapped: no code source ties it to the bonus.
  bonus: ['cumulative bonus', 'no[- ]claim bonus', 'ncb'],
};

// Whole-cell values that print "this benefit is not part of the policy".
const NOT_COVERED_VALUES = new Set(['not covered', 'not applicable', 'not opted', 'nil', 'n.a.', 'n.a', 'na']);

// The anchor shown on the card must be a real printed word (guard C9 needs 4 or more characters), so a 3-letter "NCB" label gives no hit.
const MIN_ANCHOR_LENGTH = 4;

const squashSpaces = text => String(text).replace(/\s+/g, ' ').trim();

export function scheduleNotCoveredRow({ topic, clauses } = {}) {
  const labels = TOPIC_LABELS[topic];
  if (!labels || !Array.isArray(clauses)) return null;
  // A label opens a cell (line start or after "|"), then ":" "|" or "-", then the value up to the next "|" cell or the line end.
  const cell = new RegExp(`(?:^|\\|)\\s*(${labels.join('|')})\\s*[:|-]\\s*([^|]*)`, 'gi');
  let hit = null;
  for (const clause of clauses) {
    const page = clause?.page;
    for (const rawLine of String(clause?.text ?? '').split(/\r?\n/)) {
      const line = squashSpaces(rawLine);
      for (const match of line.matchAll(cell)) {
        const label = squashSpaces(match[1]);
        const value = squashSpaces(match[2]);
        // Any other printed value for the same label (a percentage, "Not Covered under section 3") means the page is not a plain "not covered": no hit.
        if (!NOT_COVERED_VALUES.has(value.toLowerCase())) return null;
        if (hit || !Number.isInteger(page) || page < 1 || label.length < MIN_ANCHOR_LENGTH) continue;
        hit = {
          verdict: 'not_covered',
          reason: `Your policy schedule shows ${label}: ${value}`, // FOR LEGAL REVIEW
          clause: line,
          page,
          tier: 'own_pdf',
          anchor: label,
          // The source clause identity lets the caller show the row as the wording source of the card (document, page and clause ref).
          id: clause.id,
          documentId: clause.documentId,
          blockIndex: clause.blockIndexes?.[0] ?? null,
        };
      }
    }
  }
  return hit;
}
