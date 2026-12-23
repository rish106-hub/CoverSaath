// Contract of the multi-policy comparison card (CARD-D1, issue #814): one column per held policy, one row per question asked of every policy.
//
// Why it exists: a household with two or more policies needs each policy's own answer side by side. The card therefore has NO household-level
// answer field at all (a top-level `verdict` is an invalid key), every cell is filled only from a verdict the engine can defend, and an empty
// cell ("not read yet") always beats a wrong one. Rows 1 (covered_excluded), 2 (waiting_over), 3 (limit_payable) and 4 (user_share) are built; the other rows exist so the shape does not change.
//
// FOR LEGAL REVIEW: every fixed text in this file (cell text, source lines, lead templates).

export const POLICY_COMPARE_CARD_CONTRACT = 'policy-compare-card/v1';
export const COMPARE_CARD_MAX_COLUMNS = 5;
export const COMPARE_CARD_ROW_IDS = Object.freeze(['covered_excluded', 'waiting_over', 'limit_payable', 'user_share', 'cashless_or_pay_first']);
export const COMPARE_CARD_MODES = Object.freeze(['single', 'compare']);
export const COMPARE_CARD_CELL_STATES = Object.freeze(['yes', 'no', 'depends', 'not_read']);
export const COMPARE_CARD_BASES = Object.freeze(['wording', 'user_confirmed']);
export const COMPARE_CARD_COLUMN_LABELS = Object.freeze(['Policy 1', 'Policy 2', 'Policy 3', 'Policy 4', 'Policy 5']);
export const COMPARE_CARD_SINGLE_LABEL = 'Your policy';
export const COMPARE_CARD_QUOTE_MAX = 160;
export const COMPARE_CARD_QUOTE_MIN = 12;
export const COMPARE_CARD_LEAD_MAX = 280;
export const COMPARE_CARD_ROW_NOT_BUILT = 'row_not_built';
// Rows a cell may be filled in. A cell of any other row must stay not_read / row_not_built.
export const COMPARE_CARD_BUILT_ROWS = Object.freeze(['covered_excluded', 'waiting_over', 'limit_payable', 'user_share']);
// FOR LEGAL REVIEW: shown in a not_read cell.
export const COMPARE_CARD_NOT_READ_TEXT = 'Not read yet - check with your insurer.';
// FOR LEGAL REVIEW: source line shown under a yes/no cell.
export const COMPARE_CARD_BASIS_TEXT = Object.freeze({ user_confirmed: 'You confirmed this', wording: 'From your policy wording' });
// A cited standard-exclusion note may sit in a covered_excluded cell (CARD-R5); every other cell note is null.
export const COMPARE_CARD_NOTE_KINDS = Object.freeze(['standard_exclusion']);
export const COMPARE_CARD_ERRORS = Object.freeze([
  'card_not_object', 'keys', 'contract', 'mode', 'engine_version', 'question', 'columns', 'column_label', 'rows', 'row_order', 'cells', 'cell_column',
  'cell_state', 'cell_reason', 'cell_basis', 'cell_citation', 'quote_too_long', 'lead', 'lead_mismatch', 'legal_review', 'cell_note',
]);

const TOKEN = /^[A-Za-z0-9_.:/-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
// WHY: the lead is advice-free by construction; this runtime check is a second lock so an edited template can never recommend a policy.
const BANNED_LEAD_WORDS = /\b(buy|buying|switch|switching|should|better|best|recommend\w*|choose|choosing|prefer\w*|worse|cheaper|advise|advice|suggest\w*|pick|use)\b/i;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasExactKeys = (value, keys) => isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const isToken = value => typeof value === 'string' && TOKEN.test(value);
const codePoints = text => [...text].length;

const CARD_KEYS = ['contract', 'mode', 'engineVersion', 'question', 'columns', 'rows', 'lead', 'legalReview'];
const QUESTION_KEYS = ['ask', 'termKeys', 'member'];
const COLUMN_KEYS = ['index', 'holdingId', 'label'];
const ROW_KEYS = ['id', 'cells'];
const CELL_KEYS = ['column', 'state', 'reason', 'basis', 'citation', 'note'];
const NOTE_KEYS = ['kind', 'citation'];
const CITATION_KEYS = ['page', 'quote', 'quoteOmitted', 'documentSha256'];
const LEAD_KEYS = ['templateId', 'text'];

function joinLabels(labels) {
  if (labels.length <= 1) return labels.join('');
  if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

const SINGLE_LEADS = Object.freeze({
  yes: { templateId: 'ce_single_yes', text: 'Your policy says this is covered.' },
  no: { templateId: 'ce_single_no', text: 'Your policy says this is not covered.' },
  depends: { templateId: 'ce_single_depends', text: 'For your policy, it depends on a condition.' },
});

/**
 * The one-line lead of a card. Pure; never throws. Reads ONLY the covered_excluded row. FOR LEGAL REVIEW.
 * With two or more columns every sentence names its policies, so no template states a household-level answer.
 * Returns { templateId, text } or null (single not_read, compare with every cell not_read, a banned word or a text over 280 characters).
 */
export function renderCompareLead(card) {
  try {
    const columns = card?.columns;
    const cells = card?.rows?.[0]?.cells;
    if (!Array.isArray(columns) || !Array.isArray(cells) || card.rows[0].id !== 'covered_excluded') return null;
    let lead = null;
    if (card.mode === 'single') {
      const single = SINGLE_LEADS[cells[0]?.state];
      lead = single ? { ...single } : null;
    } else if (card.mode === 'compare') {
      const labelsBy = { yes: [], no: [], depends: [], not_read: [] };
      cells.forEach((cell, position) => {
        const label = columns[position]?.label;
        if (typeof label === 'string' && Object.hasOwn(labelsBy, cell?.state)) labelsBy[cell.state].push(label);
      });
      if (labelsBy.yes.length + labelsBy.no.length + labelsBy.depends.length === 0) return null;
      const parts = [];
      const verbs = labels => (labels.length === 1 ? 'says' : 'say');
      if (labelsBy.yes.length > 0) parts.push(`${joinLabels(labelsBy.yes)} ${verbs(labelsBy.yes)} this is covered.`);
      if (labelsBy.no.length > 0) parts.push(`${joinLabels(labelsBy.no)} ${verbs(labelsBy.no)} this is not covered.`);
      if (labelsBy.depends.length > 0) parts.push(`For ${joinLabels(labelsBy.depends)}, it depends on a condition.`);
      if (labelsBy.not_read.length > 0) parts.push(`${joinLabels(labelsBy.not_read)} ${labelsBy.not_read.length === 1 ? 'is' : 'are'} not read yet; check with the insurer.`);
      lead = { templateId: 'ce_parts', text: parts.join(' ') };
    }
    if (lead === null) return null;
    if (BANNED_LEAD_WORDS.test(lead.text) || lead.text.length > COMPARE_CARD_LEAD_MAX) return null;
    return lead;
  } catch {
    return null;
  }
}

function citationErrors(cell, errors) {
  const { citation } = cell;
  if (!hasExactKeys(citation, CITATION_KEYS)) { errors.add('cell_citation'); return; }
  if (!Number.isInteger(citation.page) || citation.page < 1) errors.add('cell_citation');
  if (citation.quote !== null) {
    if (typeof citation.quote !== 'string') errors.add('cell_citation');
    else if (codePoints(citation.quote) > COMPARE_CARD_QUOTE_MAX) errors.add('quote_too_long');
    else if (codePoints(citation.quote) < COMPARE_CARD_QUOTE_MIN) errors.add('cell_citation');
  }
  if (typeof citation.quoteOmitted !== 'boolean' || citation.quoteOmitted !== (citation.quote === null)) errors.add('cell_citation');
  if (citation.documentSha256 !== null && !(typeof citation.documentSha256 === 'string' && SHA256.test(citation.documentSha256))) errors.add('cell_citation');
}

// WHY: a note is a cited fact in one row only; it carries kind and citation and nothing else, so it can never smuggle a verdict.
function noteErrors(note, rowId, errors) {
  if (rowId !== 'covered_excluded' || !hasExactKeys(note, NOTE_KEYS) || !COMPARE_CARD_NOTE_KINDS.includes(note.kind)) { errors.add('cell_note'); return; }
  const found = new Set();
  citationErrors({ citation: note.citation }, found);
  if (found.size > 0) errors.add('cell_note');
}

function cellErrors(cell, position, rowId, errors) {
  if (!hasExactKeys(cell, CELL_KEYS)) { errors.add('cells'); return; }
  if (cell.column !== position) errors.add('cell_column');
  if (!COMPARE_CARD_CELL_STATES.includes(cell.state)) { errors.add('cell_state'); return; }
  if (!isToken(cell.reason)) errors.add('cell_reason');
  if (cell.note !== null) noteErrors(cell.note, rowId, errors);
  if (!COMPARE_CARD_BUILT_ROWS.includes(rowId) && (cell.state !== 'not_read' || cell.reason !== COMPARE_CARD_ROW_NOT_BUILT)) errors.add('cells');
  // WHY: a wait is over or not over; "it depends" would hide a missing date behind a condition.
  if (rowId === 'waiting_over' && cell.state === 'depends') errors.add('cells');
  // WHY: a limit cell only says "a limit applies" once confirmed; never inferring "no limit" and never "it depends".
  if (rowId === 'limit_payable' && (cell.state === 'no' || cell.state === 'depends')) errors.add('cells');
  if (rowId === 'user_share' && (cell.state === 'no' || cell.state === 'depends')) errors.add('cells');
  if (cell.state === 'yes' || cell.state === 'no') {
    if (!COMPARE_CARD_BASES.includes(cell.basis)) { errors.add('cell_basis'); return; }
    if (cell.basis === 'wording') citationErrors(cell, errors);
    else if (cell.citation !== null) errors.add('cell_citation');
  } else {
    if (cell.basis !== null) errors.add('cell_basis');
    if (cell.citation !== null) errors.add('cell_citation');
  }
}

/** Shape and invariant check of a card. Never throws. Returns { valid, errors } with errors from COMPARE_CARD_ERRORS. */
export function validatePolicyCompareCard(card) {
  const errors = new Set();
  try {
    if (!isObject(card)) return { valid: false, errors: ['card_not_object'] };
    if (!hasExactKeys(card, CARD_KEYS)) errors.add('keys');
    if (card.contract !== POLICY_COMPARE_CARD_CONTRACT) errors.add('contract');
    if (!COMPARE_CARD_MODES.includes(card.mode)) errors.add('mode');
    if (card.engineVersion !== null && !isToken(card.engineVersion)) errors.add('engine_version');
    const { question } = card;
    if (!hasExactKeys(question, QUESTION_KEYS) || question.ask !== 'is_covered' || !Array.isArray(question.termKeys)
      || question.termKeys.length < 1 || question.termKeys.length > 3 || !question.termKeys.every(isToken) || !isToken(question.member)) errors.add('question');

    const { columns } = card;
    let columnsOk = Array.isArray(columns) && columns.length >= 1 && columns.length <= COMPARE_CARD_MAX_COLUMNS;
    if (columnsOk) {
      const seen = new Set();
      columns.forEach((column, position) => {
        if (!hasExactKeys(column, COLUMN_KEYS) || column.index !== position || typeof column.holdingId !== 'string' || column.holdingId === '' || seen.has(column.holdingId)) {
          columnsOk = false;
          errors.add('columns');
          return;
        }
        seen.add(column.holdingId);
        const expectedLabel = columns.length === 1 ? COMPARE_CARD_SINGLE_LABEL : COMPARE_CARD_COLUMN_LABELS[position];
        if (column.label !== expectedLabel) errors.add('column_label');
      });
    } else {
      errors.add('columns');
    }
    if (columnsOk && COMPARE_CARD_MODES.includes(card.mode) && (columns.length === 1) !== (card.mode === 'single')) errors.add('mode');

    const { rows } = card;
    let rowsOk = Array.isArray(rows);
    if (!rowsOk) errors.add('rows');
    else {
      const expectedIds = card.mode === 'single' ? [COMPARE_CARD_ROW_IDS[0]] : COMPARE_CARD_ROW_IDS;
      if (rows.length !== expectedIds.length || rows.some((row, position) => row?.id !== expectedIds[position])) { errors.add('row_order'); rowsOk = false; }
      for (const row of rows) {
        if (!hasExactKeys(row, ROW_KEYS) || !Array.isArray(row.cells)) { errors.add('rows'); rowsOk = false; continue; }
        if (columnsOk && row.cells.length !== columns.length) { errors.add('cells'); rowsOk = false; continue; }
        row.cells.forEach((cell, position) => cellErrors(cell, position, row.id, errors));
      }
    }

    if (card.legalReview !== true) errors.add('legal_review');
    if (card.lead !== null) {
      if (!hasExactKeys(card.lead, LEAD_KEYS) || typeof card.lead.templateId !== 'string' || typeof card.lead.text !== 'string') errors.add('lead');
      else if (columnsOk && rowsOk) {
        const expected = renderCompareLead(card);
        if (expected === null || expected.templateId !== card.lead.templateId || expected.text !== card.lead.text) errors.add('lead_mismatch');
      }
    } else if (columnsOk && rowsOk && renderCompareLead(card) !== null) {
      errors.add('lead_mismatch');
    }
  } catch {
    errors.add('keys');
  }
  return { valid: errors.size === 0, errors: [...errors] };
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

/** Deep-freezes a card in place and returns it. */
export const freezePolicyCompareCard = card => deepFreeze(card);
