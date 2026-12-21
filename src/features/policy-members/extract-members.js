// Policy-members extractor: reads the insured members (name, printed relation, listed pre-existing conditions, insured-since
// date) from Sarvam-shaped layout pages ([{ page, blocks: [{ tag, text }] }]) with deterministic code only.
// Why it exists: insurers print the member list in many layouts (header table, table continued on the next page, key-value
// lines, numbered lines, one card per member, one column per member, a separate medical-history table). A missed member, a
// wrong relation, or a nominee counted as a member breaks every later chat answer, and a model pass is ruled out (owner
// decision Q3: names must not reach a provider before the privacy gate knows them).
//
// Precision rules, all on purpose:
// - A table is a member table only when one row in its first 3 rows holds both a name header and a relation header, or its
//   first column holds name and relation labels (card or one-column-per-member layouts). A premium table or a nominee
//   table has no such pair, so it adds nobody.
// - Deep header (A-F5): when OCR merges the proposer table and the member table, the header may sit below key-value rows. Past
//   the first 3 rows a name + relation row counts only when the row under it is a strict member row. Only the unbroken run of
//   single-cell rows directly above the header is its title. In a merged table the rows above the header may name the proposer
//   (never a member), and reading stops at a party heading, a party name cell or a second header.
//   Such a table (deep header, new insured-persons label, or a party row above a top-3 header) is kept only when a labelled proposer is one of its members; otherwise it reads 0 members (warning proposer_not_member).
// - Table evidence decides first, because the table itself says who it lists. For a header table the first matching step wins:
//   (1) a name header that says insured or member: read; (2) a title row above the header that names a party: skip;
//   (3) a title row that says insured, member or covered: read; (4) a Self row (name plus a relation that maps to self): read,
//   because a nominee is never the proposer's Self; (5) a nominee, appointee or share column: skip, except that a Nominee column beside a plain name header (Name, Member Name,
//   Naam) is member evidence and a premium or cost share column is no party evidence (T1.R5); (6) a member column (listed
//   conditions, insured since, sum insured, premium, bonus, date of birth, member or customer id, UHID, height, weight): read.
//   TPA, agent, hospital, employer and percentage columns are deliberately not party evidence: member tables print them.
// - Only a table with no evidence either way falls back to the party heading above it (step 7): a live nominee, appointee,
//   agent, TPA or proposer section guards the table unless the section is spent (the party's own record was printed as key-value
//   lines), in which case the table is read minus the names that record already printed. No evidence and no live section: read.
//   The owner fail direction is pinned: when a table is truly ambiguous, read it, because a leaked nominee costs one tap in
//   "Not on this policy" while a dropped family member is worse.
// - A table without a header continues the previous member table only on the same or next page, with the same column
//   count, and only when the relation cell is a known relation word.
// - Key-value and numbered-line members need a relation, because a bare "Name: X" line is too common to trust.
// - Age band (RM2.3, #453): after a table or record is read, an Age or Date of birth column, label row or key gives the member a
//   coarse band (0-5, 6-12, 13-17, 18-30, 31-45, 46-60, 61+). A date of birth wins over a printed age and needs the caller's
//   `now`; it becomes a band and is dropped, never returned. A table under a party heading or title, a table whose labels also
//   name a nominee, appointee or proposer, two age or two DOB columns, a key-value age after a party key, and numbered lines
//   give no band. Unreadable, future or over-120 values give null; the member is kept and warnings do not change.
// Pure: no I/O, no logging, input is never mutated. Warnings are codes only, never a printed name.
import { tableRows } from '../ai-analysis/eval-extractor.js';
import { isKnownRelationWord, mapPrintedRelation } from './relation-map.js';
import { PED_LOADING_LINE, conditionIdsOf, isGenericPed, parseListedConditions, stripPedPrefix } from './condition-lexicon.js';
import { readAnnexureConditions } from './annexure-conditions.js';
import { ageBandForYears, ageInYears } from '../../contracts/capture-registry.js';

const SKIPPED_TAGS = new Set(['image', 'image-caption']);
const MAX_MEMBERS = 40;
const HEADER_SCAN_ROWS = 3;
const MAX_HEADING_WORDS = 7;

const normalizeLabel = text => String(text ?? '').toLowerCase().replace(/['’]/g, '').replace(/\(s\)/g, 's').replace(/[^a-z0-9]+/g, ' ').trim();
const wordsOf = normalized => (normalized ? normalized.split(' ') : []);

// Labels first accepted by A-F5. A table that is readable only through one of them is held to the proposer check (see riskyRead).
const NEW_NAME_LABELS = ['name of the insured persons', 'name of insured persons', 'names of insured persons', 'names of the insured persons'];
const NAME_LABELS = new Set([
  'name', 'full name', 'naam', 'insured', 'insured name', 'insured person', 'insured persons', 'insured persons name',
  'insured member', 'insured members', 'member', 'members', 'member name', 'name of insured', 'name of the insured',
  'name of insured person', 'name of the insured person', 'name of member', 'name of insured member', 'members name',
  ...NEW_NAME_LABELS,
]);
const NUMBER_LABELS = new Set(['sr no', 'sr', 's no', 'sl no', 'sno', 'serial no', 'serial number', 'member no', 'member number', 'member id', 'no', 'sr number']);
const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'smt', 'shri', 'master', 'miss', 'dr']);
// Words that may surround "proposer" in a label that holds the proposer's own name; "Proposer Address" is not one.
const PROPOSER_NAME_LABEL_WORDS = new Set(['proposer', 'policyholder', 'policy', 'holder', 'name', 'of', 'the', 'full', 'details', 'detail']);
const BLOCKED_WORDS = new Set(['nominee', 'appointee', 'agent', 'tpa', 'broker', 'advisor', 'intermediary', 'hospital', 'employer']);

// Insurers print "Nominee(s)", "Nominee's" and "Nominees" for the same section; all must read as the singular party word.
// Only the listed party words are folded, so a real word such as "members" is never touched.
const PARTY_PLURALS = new Map([
  ['nominees', 'nominee'], ['appointees', 'appointee'], ['agents', 'agent'], ['tpas', 'tpa'], ['brokers', 'broker'],
  ['advisors', 'advisor'], ['advisers', 'advisor'], ['adviser', 'advisor'], ['intermediaries', 'intermediary'],
  ['proposers', 'proposer'], ['policyholders', 'policyholder'],
]);
const foldPartyWord = word => PARTY_PLURALS.get(word) ?? word;

// Returns { kind, insured } for a header cell or a key, or null when the label means nothing here.
function classifyLabel(text) {
  const words = wordsOf(normalizeLabel(text)).filter(word => !/^\d+$/.test(word));
  const normalized = words.join(' ');
  if (!normalized) return null;
  if (words.some(word => BLOCKED_WORDS.has(foldPartyWord(word)))) return null;
  const insured = words.includes('insured') || words.includes('member') || words.includes('members');
  if (words.some(word => ['relation', 'relationship', 'rishta', 'sambandh'].includes(word))) return { kind: 'relation', insured, roleOnly: false };
  if (normalized === 'role') return { kind: 'relation', insured, roleOnly: true };
  if (normalized.includes('pre existing') || normalized.includes('preexisting') || words.includes('ped') || normalized.includes('medical history')
    || normalized.includes('declared disease') || normalized.includes('declared illness')) return { kind: 'ped', insured };
  if (normalized.includes('insured since') || normalized.includes('enrolment') || normalized.includes('enrollment')
    || normalized.includes('continuous coverage') || normalized.includes('inception')) return { kind: 'since', insured };
  if (NUMBER_LABELS.has(normalized)) return { kind: 'number', insured };
  if (NAME_LABELS.has(normalized) || words.includes('naam')) return { kind: 'name', insured };
  if (words.includes('proposer') || words.includes('policyholder') || normalized.includes('policy holder')) return { kind: 'party', insured };
  return null;
}

function specFromRow(cells) {
  const spec = { name: null, relation: null, ped: null, since: null, number: null, insured: false, roleOnly: false };
  cells.forEach((cell, index) => {
    const label = classifyLabel(cell);
    if (!label || label.kind === 'party' || spec[label.kind] !== null) return;
    spec[label.kind] = index;
    if (label.kind === 'name') spec.insured = label.insured;
    if (label.kind === 'relation') spec.roleOnly = label.roleOnly;
  });
  return spec;
}

// A heading (a short line with no colon) that names a party other than an insured member.
function partyOfHeading(text) {
  const normalized = normalizeLabel(text);
  const words = wordsOf(normalized).map(foldPartyWord);
  if (!words.length || words.length > MAX_HEADING_WORDS) return null;
  if (words.includes('insured') || words.includes('member') || words.includes('members') || words.includes('covered')) return null;
  if (words.includes('nominee') || words.includes('appointee')) return 'nominee';
  if (words.includes('tpa') || normalized.includes('third party')) return 'tpa';
  if (words.some(word => ['agent', 'broker', 'advisor', 'intermediary'].includes(word))) return 'agent';
  if (words.includes('proposer') || words.includes('policyholder') || normalized.includes('policy holder')) return 'proposer';
  return null;
}

// A key that ends in a colon with nothing after it is a section heading when partyOfHeading recognises it ("Nominee Details:",
// "Details of Nominee:", "Third Party Administrator:"), unless its last word is a field word: "Agent Code:", "Nominee Name:" or
// "TPA No:" are blank fields of a form. A deny-list of field words was chosen over an allow-list of heading shapes because
// insurers print too many heading wordings to enumerate, while the blank fields of a form are a small closed set.
const FIELD_LAST_WORDS = new Set(['name', 'code', 'no', 'number', 'id', 'mobile', 'phone', 'email', 'address', 'share', 'age', 'dob']);

function partyOfBlankKey(key) {
  const words = wordsOf(normalizeLabel(key));
  if (!words.length || FIELD_LAST_WORDS.has(words[words.length - 1])) return null;
  return partyOfHeading(key);
}

// A bare "TPA:" or "Agent:" label is usually a blank form field followed by other fields, so it guards a table only when nothing
// but the table follows. Every other recognised heading keeps its guard across unrelated field lines.
function isBareFormLabel(key) {
  const words = wordsOf(normalizeLabel(key));
  return words.length === 1 && ['tpa', 'agent'].includes(foldPartyWord(words[0]));
}

// A name-label key ("Name", "Nominee Name", "TPA Name") printed inside a party section: the start of that party's own record.
function isOwnNameKey(key) {
  const rest = wordsOf(normalizeLabel(key)).map(foldPartyWord)
    .filter(word => !(BLOCKED_WORDS.has(word) || ['proposer', 'policyholder', 'policy', 'holder', 'of', 'the'].includes(word)));
  return rest.length === 1 && rest[0] === 'name';
}

// A party section is { party, ownNames, ownRelation, bareFormLabel }: ownNames and ownRelation record the party's own key-value
// record so a later table can be told apart from it. Filler words let "Nominee" + "Details" stay one heading.
const FILLER_WORDS = new Set(['details', 'detail', 'info', 'information', 'particulars', 'of', 'the', 'and', 's']);
const isFillerLine = text => { const words = wordsOf(normalizeLabel(text)); return words.length > 0 && words.every(word => FILLER_WORDS.has(word)); };
const MEMBER_WORDS = ['insured', 'member', 'members', 'covered'];
const isMemberHeading = text => wordsOf(normalizeLabel(text)).some(word => MEMBER_WORDS.includes(word));
const RELATION_KEY_WORDS = ['relation', 'relationship', 'rishta', 'sambandh'];
// A plain name label ("Name", "Member Name", "Naam") says the table lists its own people; a "Nominee" column beside it is then
// one more attribute of each member, not a nominee table.
const PLAIN_NAME_LABELS = new Set(['name', 'member name', 'insured name', 'name of insured', 'naam']);
const isPlainNameLabel = cell => PLAIN_NAME_LABELS.has(normalizeLabel(cell));
const isNomineeAttributeColumn = cell => {
  const words = wordsOf(normalizeLabel(cell)).map(foldPartyWord);
  return words.includes('nominee') && !words.includes('appointee') && !words.includes('share');
};
// "Premium share" or "cost share" is a money split between members, so `share` is party evidence only without those words.
function isPartyColumn(cell, plainNameTable = false) {
  const words = wordsOf(normalizeLabel(cell)).map(foldPartyWord);
  if (plainNameTable && isNomineeAttributeColumn(cell)) return false;
  const moneyShare = words.some(word => ['premium', 'cost'].includes(word));
  return words.some(word => ['nominee', 'appointee'].includes(word) || (word === 'share' && !moneyShare));
}
function isMemberColumn(cell) {
  const label = classifyLabel(cell);
  if (label && (label.kind === 'ped' || label.kind === 'since')) return true;
  const normalized = normalizeLabel(cell);
  const words = wordsOf(normalized);
  return ['sum insured', 'premium', 'bonus', 'date of birth', 'birth date', 'member id', 'customer id'].some(part => normalized.includes(part))
    || words.some(word => ['dob', 'uhid', 'height', 'weight'].includes(word));
}
const isSelfRelation = text => isKnownRelationWord(text) && mapPrintedRelation(text) === 'self';
// Every party section guards, not only nominee: agent, TPA and proposer headings above a no-evidence table were leaking rows.
const sectionGuards = sec => Boolean(sec);
// Spent = the party's own record was printed, so a following no-evidence table lists somebody else. A nominee has a family
// relation, so it needs name and relation; other parties have none, so a printed name is enough.
const sectionSpent = sec => (sec.party === 'nominee' ? sec.ownNames.size > 0 && sec.ownRelation : sec.ownNames.size > 0);

// RM2.3: age and date-of-birth columns are found by their own detector, applied only after a table was already read, so the
// read/skip decision (and the party guard) cannot change. A label that names any party never counts.
const AGE_EXCLUDED_WORDS = new Set(['nominee', 'appointee', 'agent', 'tpa', 'broker', 'advisor', 'intermediary', 'hospital', 'employer', 'proposer', 'policyholder', 'entry', 'proof']);
function ageKindOf(text) {
  const normalized = normalizeLabel(text);
  const words = wordsOf(normalized).map(foldPartyWord);
  if (!words.length || words.length > 6 || normalized.includes('policy holder') || words.some(word => AGE_EXCLUDED_WORDS.has(word))) return null;
  if (normalized.includes('date of birth') || normalized.includes('birth date') || words.includes('dob') || normalized.includes('d o b')) return 'dob';
  return words.includes('age') ? 'age' : null;
}
const NO_AGE_COLUMNS = Object.freeze({ age: null, dob: null });
const PARTY_ATTRIBUTE_WORDS = new Set(['nominee', 'appointee', 'proposer', 'policyholder']);
// Fail safe: a table that also names a nominee, appointee or proposer anywhere in its labels, or prints two age or two DOB
// columns, gives no band at all (whose age it is cannot be told).
function ageColumnsOf(cells, skip = []) {
  const found = { age: [], dob: [] };
  let party = false;
  cells.forEach((cell, index) => {
    const normalized = normalizeLabel(cell);
    if (wordsOf(normalized).map(foldPartyWord).some(word => PARTY_ATTRIBUTE_WORDS.has(word)) || normalized.includes('policy holder')) party = true;
    if (skip.includes(index)) return;
    const kind = ageKindOf(cell);
    if (kind) found[kind].push(index);
  });
  if (party || found.age.length > 1 || found.dob.length > 1) return NO_AGE_COLUMNS;
  return { age: found.age[0] ?? null, dob: found.dob[0] ?? null };
}
const AGE_CELL = /^(\d{1,3})\s*(?:y|yr|yrs|year|years)?\.?$/i;
// A date of birth becomes a band against `now` and is then dropped; it is never returned, stored or logged.
function ageBandOf(ageText, dobText, now) {
  const born = now instanceof Date && !Number.isNaN(now.getTime()) ? parseScheduleDate(dobText) : null;
  const fromBirth = born ? ageBandForYears(ageInYears(born, now)) : null;
  if (fromBirth) return fromBirth;
  const match = AGE_CELL.exec(String(ageText ?? '').trim());
  const years = match ? Number(match[1]) : null;
  return years !== null && years <= 120 ? ageBandForYears(years) : null;
}

const NOT_A_NAME = new Set(['total', 'grand total', 'sub total', 'subtotal', 'name', 'none', 'nil', 'na', 'n a', 'not applicable']);

function looksLikeName(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed.length < 2 || trimmed.length > 80) return false;
  if (!/\p{L}{2}/u.test(trimmed) || /\d{3,}/.test(trimmed) || trimmed.includes(':')) return false;
  if (NOT_A_NAME.has(normalizeLabel(trimmed)) || isKnownRelationWord(trimmed)) return false;
  return true;
}

// Keeps non-Latin letters so printed Devanagari or other-script names get a distinct key; labels still use ASCII normalizeLabel.
const nameKey = text => String(text ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();

// Compares a printed proposer with the printed members: honorifics and order do not matter.
const personKey = text => nameKey(text).split(' ').filter(token => token && !HONORIFICS.has(token)).sort().join(' ');

const distinctCellsOf = cells => [...new Set(cells.map(cell => String(cell ?? '').trim()).filter(Boolean))];

function isStrictMemberRow(cells, spec) {
  const relationPrinted = cells[spec.relation] ?? '';
  return looksLikeName(cells[spec.name] ?? '') && isKnownRelationWord(relationPrinted)
    && !normalizeLabel(relationPrinted).split(' ').some(word => BLOCKED_WORDS.has(word));
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function isoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  const real = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return real && year >= 1900 && year <= 2100 ? `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` : null;
}

export function parseScheduleDate(text) {
  const value = String(text ?? '').trim();
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value);
  if (match) return isoDate(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(value);
  if (match) return isoDate(Number(match[3]), Number(match[2]), Number(match[1]));
  match = /^(\d{1,2})[\s-]+([A-Za-z]{3})[A-Za-z]*[\s,.-]+(\d{4})$/.exec(value);
  if (match && MONTHS.includes(match[2].toLowerCase())) return isoDate(Number(match[3]), MONTHS.indexOf(match[2].toLowerCase()) + 1, Number(match[1]));
  match = /^([A-Za-z]{3})[A-Za-z]*\s+(\d{1,2}),?\s+(\d{4})$/.exec(value);
  if (match && MONTHS.includes(match[1].toLowerCase())) return isoDate(Number(match[3]), MONTHS.indexOf(match[1].toLowerCase()) + 1, Number(match[2]));
  return null;
}

const AGE_OR_SEX_PART = /^(age\b.*|\d{1,3}(\s*(y|yr|yrs|year|years))?|m|f|male|female)$/i;

function parseNumberedLine(line) {
  const match = /^\s*\d{1,2}\s*[.)]\s+(.+)$/.exec(line);
  if (!match) return null;
  const parts = match[1].split(/\s+[-–—]\s+|\s*\|\s*/).map(part => part.trim()).filter(Boolean);
  if (parts.length < 2 || !looksLikeName(parts[0]) || !isKnownRelationWord(parts[1])) return null;
  let sinceText = '';
  const pedParts = [];
  for (const part of parts.slice(2)) {
    if (AGE_OR_SEX_PART.test(part)) continue;
    if (parseScheduleDate(part)) sinceText = part;
    else pedParts.push(part);
  }
  return { printedName: parts[0], relationPrinted: parts[1], pedText: pedParts.join(', '), sinceText };
}

function* blocksOf(pages) {
  for (const entry of Array.isArray(pages) ? pages : []) {
    if (!entry || !Array.isArray(entry.blocks)) continue;
    for (const [blockIndex, block] of entry.blocks.entries()) {
      if (block && typeof block.text === 'string' && !SKIPPED_TAGS.has(block.tag)) yield { page: entry.page, blockIndex, block };
    }
  }
}

// Reads every layout in one pass over the blocks in page order. `state` is the member table that a headerless table on the
// next page may continue; `section` is the party heading that guards the next table and the lines after it.
export function extractInsuredMembers(pages, { now = null } = {}) {
  const found = [];
  const medical = [];
  const pedLines = [];
  const warnings = new Set();
  let proposer = null;
  let section = null;
  const startSection = (party, bareFormLabel = false) => { section = { party, ownNames: new Set(), ownRelation: false, bareFormLabel }; };
  let tableState = null;
  let kvRecord = null;
  let kvRecords = [];

  // riskyRead: a table was read only because of A-F5 (deep header, a new label, or a party row above a top-3 header). Such a table is kept
  // only when the labelled proposer is one of its members; otherwise the holding stays unread, as the extractor did before A-F5.
  let riskyRead = false;
  const setProposer = (printedName, page, blockIndex) => {
    if (!proposer && looksLikeName(printedName)) proposer = { printedName: printedName.trim(), page, blockIndex };
  };

  const acceptRow = ({ rowKey, printedName, relationPrinted, pedText = '', sinceText = '', memberNumber = null, page, blockIndex, ageText = '', dobText = '' }) => {
    found.push({ rowKey, printedName: printedName.trim(), relationPrinted: String(relationPrinted ?? '').trim(), pedText, sinceText, memberNumber, page, blockIndex, ageText, dobText });
  };

  function readMemberRows(rows, firstRow, state, page, blockIndex, { strict, skipNames = null, preamble = false, deep = false }) {
    let accepted = 0;
    for (let rowIndex = firstRow; rowIndex < rows.length; rowIndex += 1) {
      const cells = rows[rowIndex];
      if (strict && cells.length !== state.columns) continue;
      const again = specFromRow(cells);
      if (preamble) {
        // Key-value rows above the header: the member rows end where another party's block or a second header starts.
        const distinct = distinctCellsOf(cells);
        if (distinct.length === 1 && partyOfHeading(distinct[0])) break;
        if (again.name !== null && again.relation !== null) break;
        const nameWords = wordsOf(normalizeLabel(cells[state.spec.name] ?? '')).map(foldPartyWord);
        if (nameWords.some(word => BLOCKED_WORDS.has(word) || word === 'proposer' || word === 'policyholder')) break;
        if (classifyLabel(cells[state.spec.name] ?? '') !== null) continue;
      }
      // A header found below the first rows is trusted only for rows that print a relation; a plain header keeps rows without one.
      if (deep && !isKnownRelationWord(cells[state.spec.relation] ?? '')) continue;
      if (again.name !== null && again.relation !== null) {
        state.spec = again;
        state.columns = cells.length;
        state.ages = state.agesAllowed ? ageColumnsOf(cells, [again.name, again.relation]) : NO_AGE_COLUMNS;
        continue;
      }
      const { spec } = state;
      const printedName = cells[spec.name] ?? '';
      const relationPrinted = cells[spec.relation] ?? '';
      if (!looksLikeName(printedName)) {
        if (relationPrinted.trim()) warnings.add('row_without_name');
        continue;
      }
      if (normalizeLabel(relationPrinted).split(' ').some(word => BLOCKED_WORDS.has(word))) continue;
      if (skipNames?.has(nameKey(printedName))) continue;
      const known = isKnownRelationWord(relationPrinted);
      if ((strict || spec.roleOnly) && !known) continue;
      if (!relationPrinted.trim()) warnings.add('relation_missing');
      const numberCell = spec.number === null ? '' : (cells[spec.number] ?? '').trim();
      state.count += 1;
      const ages = state.ages ?? NO_AGE_COLUMNS;
      acceptRow({
        rowKey: `${page}:${blockIndex}:${rowIndex}`, printedName, relationPrinted,
        pedText: spec.ped === null ? '' : (cells[spec.ped] ?? ''), sinceText: spec.since === null ? '' : (cells[spec.since] ?? ''),
        memberNumber: /^\d{1,3}$/.test(numberCell) ? String(Number(numberCell)) : String(state.count), page, blockIndex,
        ageText: ages.age === null ? '' : (cells[ages.age] ?? ''), dobText: ages.dob === null ? '' : (cells[ages.dob] ?? ''),
      });
      accepted += 1;
    }
    return accepted;
  }

  // Layouts (e) and the one-column-per-member variant: labels in column 1, one record per value column, a repeated name
  // label starts the next record.
  function readLabelFirstTable(rows, page, blockIndex, guardSection) {
    const kinds = rows.map(cells => classifyLabel(cells[0] ?? ''));
    const hasName = kinds.some(label => label?.kind === 'name');
    const hasRelation = kinds.some(label => label?.kind === 'relation');
    if (!hasName || !hasRelation) return false;
    const insuredLabel = kinds.some(label => label?.kind === 'name' && label.insured);
    const plainNameTable = rows.some(cells => isPlainNameLabel(cells[0] ?? ''));
    const partyLabel = rows.some(cells => isPartyColumn(cells[0] ?? '', plainNameTable));
    const selfValue = rows.some((cells, index) => kinds[index]?.kind === 'relation' && cells.slice(1).some(isSelfRelation));
    const memberLabel = rows.some(cells => isMemberColumn(cells[0] ?? '') || (plainNameTable && isNomineeAttributeColumn(cells[0] ?? '')));
    let read;
    if (insuredLabel) read = true;
    else if (selfValue) read = true;
    else if (partyLabel) read = false;
    else if (memberLabel) read = true;
    else read = !(sectionGuards(guardSection) && !sectionSpent(guardSection));
    // The echo filter applies only when no table evidence decided and a spent section's own record was printed (step 7).
    const skipNames = read && !insuredLabel && !selfValue && !memberLabel && sectionGuards(guardSection) ? guardSection.ownNames : null;
    if (!read) {
      if (guardSection?.party === 'proposer') {
        const nameRow = rows.find(cells => classifyLabel(cells[0] ?? '')?.kind === 'name');
        if (nameRow) setProposer(nameRow[1] ?? '', page, blockIndex);
      }
      return true;
    }
    const ageRows = guardSection ? NO_AGE_COLUMNS : ageColumnsOf(rows.map(cells => cells[0] ?? ''));
    const columns = Math.max(...rows.map(cells => cells.length));
    for (let column = 1; column < columns; column += 1) {
      let record = null;
      const records = [];
      rows.forEach((cells, rowIndex) => {
        const label = kinds[rowIndex];
        const value = (cells[column] ?? '').trim();
        if (!label) {
          if (record && rowIndex === ageRows.age) record.ageText = value;
          else if (record && rowIndex === ageRows.dob) record.dobText = value;
          return;
        }
        if (label.kind === 'name') {
          record = { printedName: value, relationPrinted: '', pedText: '', sinceText: '', ageText: '', dobText: '', rowKey: `${page}:${blockIndex}:c${column}r${rowIndex}` };
          records.push(record);
        } else if (record && label.kind === 'relation') record.relationPrinted = value;
        else if (record && label.kind === 'ped') record.pedText = value;
        else if (record && label.kind === 'since') record.sinceText = value;
      });
      for (const item of records) {
        if (!looksLikeName(item.printedName)) continue;
        if (skipNames?.has(nameKey(item.printedName))) continue;
        if (!item.relationPrinted) warnings.add('relation_missing');
        acceptRow({ ...item, memberNumber: null, page, blockIndex });
      }
    }
    return true;
  }

  // Finds the header of a separate medical-history (or special-conditions) table. A header printed over two rows ("Declared Pre-" over
  // "existing Disease") is merged only when row h+1 is plainly a header continuation: same cell count, no colon or digit and at most 3
  // words per cell, and the joined name cell must read as a name label. A data row such as "Plan A | ANITA RAO | | Pre Existing Disease
  // Loading:X" fails the colon test, and one such as "Plan A | ANITA RAO | | |" fails the name-label test, so a member row is never
  // swallowed into the header. The merge also has to change the outcome: it is tried only when no single row gave a PED column.
  function medicalHeaderOf(rows) {
    const limit = Math.min(HEADER_SCAN_ROWS, rows.length);
    const qualifies = spec => spec.ped !== null && spec.relation === null && (spec.number !== null || spec.name !== null);
    for (let headerIndex = 0; headerIndex < limit; headerIndex += 1) {
      const spec = specFromRow(rows[headerIndex]);
      if (qualifies(spec)) return { cells: rows[headerIndex], spec, firstData: headerIndex + 1 };
    }
    for (let headerIndex = 0; headerIndex < limit && headerIndex + 1 < rows.length; headerIndex += 1) {
      const top = rows[headerIndex];
      const bottom = rows[headerIndex + 1];
      if (top.length !== bottom.length) continue;
      if (bottom.some(cell => /[:\d]/.test(cell) || cell.split(/\s+/).filter(Boolean).length > 3)) continue;
      const cells = top.map((cell, index) => [cell, bottom[index]].filter(Boolean).join(' '));
      const spec = specFromRow(cells);
      if (!qualifies(spec) || spec.name === null || classifyLabel(cells[spec.name])?.kind !== 'name') continue;
      return { cells, spec, firstData: headerIndex + 2 };
    }
    return null;
  }

  // #749: some schedules split the loading line over two cells of the same row: "Pre Existing Disease" in the Exclusion cell and
  // "Loading:X" in the Loading Reason cell. The plain "Loading:X" cell is read only when another cell of that row (not the name)
  // is exactly a generic pre-existing-disease marker, and X has no digit or percent sign, so "Loading:25%" stays a premium loading.
  // The Exclusion cell is only the marker here; its text is never read as a condition.
  function isSplitPedLoading(cells, loadingIndex, nameIndex) {
    if (loadingIndex === -1) return false;
    const loading = cells[loadingIndex] ?? '';
    const match = /^\s*loading\s*[:：]\s*(.*)$/i.exec(loading);
    if (!match || !match[1].trim() || /[\d%]/.test(match[1])) return false;
    return cells.some((cell, index) => index !== loadingIndex && index !== nameIndex
      && /pre[\s-]?existing/i.test(cell ?? '') && isGenericPed(cell));
  }

  // The declared-PED cell wins; when it is empty or generic, the "Loading Reason" cell is read, but only when it is a pre-existing
  // disease loading line ("Premium Loading:10%" is not). The Exclusion column is never read: an exclusion is not a declared condition.
  function readMedicalTable(rows, page, blockIndex) {
    const header = medicalHeaderOf(rows);
    if (!header) return false;
    const { spec, cells: headerCells, firstData } = header;
    const loadingIndex = headerCells.findIndex(cell => wordsOf(normalizeLabel(cell)).includes('loading'));
    for (const cells of rows.slice(firstData)) {
      const number = spec.number === null ? '' : (cells[spec.number] ?? '').trim();
      const printedName = spec.name === null ? '' : (cells[spec.name] ?? '');
      // A plan-name stub row ("s" under "OptimaSecurePlu") has no person on it.
      if (spec.name !== null && !looksLikeName(printedName) && !/^\d{1,3}$/.test(number)) continue;
      let pedText = stripPedPrefix(cells[spec.ped] ?? '').trim();
      if (!pedText || isGenericPed(pedText)) {
        const loading = loadingIndex === -1 ? '' : (cells[loadingIndex] ?? '');
        pedText = PED_LOADING_LINE.test(loading) || isSplitPedLoading(cells, loadingIndex, spec.name) ? stripPedPrefix(loading).trim() : '';
      }
      medical.push({
        memberNumber: /^\d{1,3}$/.test(number) ? String(Number(number)) : null,
        nameKey: spec.name === null ? null : nameKey(printedName),
        pedText, page, blockIndex,
      });
    }
    return true;
  }

  // Merged table: key-value rows above the member header may print the proposer. They never become members or change the section.
  function readMergedPreamble(preambleRows, page, blockIndex) {
    let afterProposerHeading = false;
    for (const cells of preambleRows) {
      const distinct = distinctCellsOf(cells);
      if (classifyLabel(cells[0] ?? '')?.kind === 'party' && cells[1]) {
        const labelWords = wordsOf(normalizeLabel(cells[0])).map(foldPartyWord).filter(word => !PROPOSER_NAME_LABEL_WORDS.has(word));
        if (labelWords.length === 0) setProposer(cells[1], page, blockIndex);
      } else if (afterProposerHeading && classifyLabel(cells[0] ?? '')?.kind === 'name') { setProposer(cells[1] ?? '', page, blockIndex); afterProposerHeading = false; }
      if (distinct.length === 1 && partyOfHeading(distinct[0]) === 'proposer') afterProposerHeading = true;
    }
  }

  function processTable(rows, page, blockIndex) {
    const guardSection = section;
    section = null;
    let headerIndex = -1;
    let spec = null;
    for (let index = 0; index < Math.min(HEADER_SCAN_ROWS, rows.length); index += 1) {
      const candidate = specFromRow(rows[index]);
      if (candidate.name !== null && candidate.relation !== null) { headerIndex = index; spec = candidate; break; }
    }
    // A header below the first rows (merged proposer + member table) counts only when the next row is a real member row, so a
    // premium or nominee table that happens to print Name and Relation lower down is never read.
    for (let index = HEADER_SCAN_ROWS; !spec && index < rows.length - 1; index += 1) {
      const candidate = specFromRow(rows[index]);
      if (candidate.name !== null && candidate.relation !== null && isStrictMemberRow(rows[index + 1], candidate)) { headerIndex = index; spec = candidate; }
    }
    if (spec) {
      const titleRows = [];
      for (let index = headerIndex - 1; index >= 0; index -= 1) {
        const distinct = distinctCellsOf(rows[index]);
        if (distinct.length !== 1) break;
        titleRows.unshift(distinct[0]);
      }
      const preambleKv = rows.slice(0, headerIndex).some(cells => distinctCellsOf(cells).length >= 2);
      const deepHeader = headerIndex >= HEADER_SCAN_ROWS;
      if (preambleKv) readMergedPreamble(rows.slice(0, headerIndex), page, blockIndex);
      const titleParty = titleRows.map(partyOfHeading).find(Boolean);
      const header = rows[headerIndex];
      const otherCells = header.filter((cell, index) => index !== spec.name && index !== spec.relation);
      const body = rows.slice(headerIndex + 1);
      const plainNameHeader = isPlainNameLabel(header[spec.name] ?? '');
      let read;
      let party = null;
      let skipNames = null;
      let step;
      if (spec.insured) { read = true; step = '1 insured name header: read'; }
      else if (titleParty) { read = false; party = titleParty; step = `2 title names ${titleParty}: skip`; }
      else if (titleRows.some(isMemberHeading)) { read = true; step = '3 title names insured: read'; }
      else if (body.some(cells => looksLikeName(cells[spec.name] ?? '') && isSelfRelation(cells[spec.relation] ?? ''))) { read = true; step = '4 Self row: read'; }
      else if (otherCells.some(cell => isPartyColumn(cell, plainNameHeader))) { read = false; step = '5 nominee column: skip'; }
      else if (otherCells.some(cell => isMemberColumn(cell) || (plainNameHeader && isNomineeAttributeColumn(cell)))) { read = true; step = '6 member column: read'; }
      else if (sectionGuards(guardSection)) {
        read = sectionSpent(guardSection);
        party = guardSection.party;
        if (read) skipNames = guardSection.ownNames;
        step = read ? `7 ${party} record printed: read (echo dropped)` : `7 live ${party} section: skip`;
      } else { read = true; step = '8 no evidence, no live section: read'; }
      if (!read) {
        if (party === 'proposer' && rows[headerIndex + 1]) setProposer(rows[headerIndex + 1][spec.name] ?? '', page, blockIndex);
        tableState = null;
        return;
      }
      // A header that yields nobody (an empty or junk table) must not replace the header a later page continues from.
      const agesAllowed = !guardSection && !titleParty;
      const next = { spec, columns: rows[headerIndex].length, page, count: 0, agesAllowed, ages: agesAllowed ? ageColumnsOf(header, [spec.name, spec.relation]) : NO_AGE_COLUMNS };
      if (readMemberRows(rows, headerIndex + 1, next, page, blockIndex, { strict: false, skipNames, preamble: preambleKv, deep: deepHeader }) > 0) {
        tableState = next;
        const partyRowAbove = preambleKv && rows.slice(0, headerIndex).some(cells => classifyLabel(cells[0] ?? '')?.kind === 'party');
        if (deepHeader || partyRowAbove || NEW_NAME_LABELS.includes(normalizeLabel(header[spec.name] ?? ''))) riskyRead = true;
      }
      return;
    }
    if (readMedicalTable(rows, page, blockIndex)) return;
    for (const cells of rows) {
      if (classifyLabel(cells[0] ?? '')?.kind === 'party' && cells[1]) setProposer(cells[1], page, blockIndex);
    }
    if (readLabelFirstTable(rows, page, blockIndex, guardSection)) { tableState = null; return; }
    const guard = guardSection?.party ?? null;
    if (guard === 'proposer') {
      const nameRow = rows.find(cells => classifyLabel(cells[0] ?? '')?.kind === 'name');
      if (nameRow) setProposer(nameRow[1] ?? '', page, blockIndex);
    }
    if (rows.slice(0, HEADER_SCAN_ROWS).some(cells => specFromRow(cells).name !== null)) { tableState = null; return; }
    if (tableState && !guard && page - tableState.page <= 1 && rows[0]?.length === tableState.columns) {
      // A real continuation starts with a member row. A same-width table whose first row is anything else (a nominee table
      // whose header was not recognised, a premium table) is a different table, so it adds nobody and ends the chain.
      if (isStrictMemberRow(rows[0], tableState.spec) && readMemberRows(rows, 0, tableState, page, blockIndex, { strict: true }) > 0) tableState.page = page;
      else tableState = null;
    }
  }

  function processKeyValue(key, value, page, blockIndex, lineIndex) {
    // A schedule line "<plan> <NAME> Pre Existing Disease Loading:<condition>" has the name inside the key, so it belongs to no record;
    // it is kept aside and attached to the one member whose name it prints. It changes neither the section nor the open record.
    if (PED_LOADING_LINE.test(`${key}:`) && value.trim()) { pedLines.push({ keyText: key, value: value.trim() }); return; }
    // "Nominee Details:" is a heading that happens to end in a colon: the key names a party and nothing follows it on the line,
    // so it guards the next table and key-value lines exactly like the same heading without the colon.
    const headingParty = value.trim() === '' ? partyOfBlankKey(key) : null;
    if (headingParty) { startSection(headingParty, isBareFormLabel(key)); kvRecord = null; return; }
    const label = classifyLabel(key);
    const keyWords = wordsOf(normalizeLabel(key)).map(foldPartyWord);
    const namesParty = keyWords.some(word => BLOCKED_WORDS.has(word) || word === 'proposer' || word === 'policyholder');
    // A filled key that names a party (Proposer Name, Agent Name, TPA Name, Policyholder) ends age capture for the open member record, so a later Age line is never pinned on the member above it.
    if (kvRecord && value.trim() && (namesParty || label?.kind === 'party')) kvRecord.ageClosed = true;
    // G1 kept: a bare "TPA:" or "Agent:" label followed by a filled field that names no party was a blank form field, not a heading.
    if (section?.bareFormLabel && value.trim() && !namesParty) section = null;
    // An insured-labelled name key starts a member record: any party section is over.
    if (label?.kind === 'name' && label.insured) section = null;
    // A filled nominee or appointee field is the nominee block being printed here.
    if (value.trim() && keyWords.some(word => word === 'nominee' || word === 'appointee') && section?.party !== 'nominee') startSection('nominee');
    if (section) {
      if (isOwnNameKey(key) && looksLikeName(value)) section.ownNames.add(nameKey(value));
      else if (keyWords.some(word => RELATION_KEY_WORDS.includes(word)) && value.trim()) section.ownRelation = true;
    }
    if (!label) {
      const kind = section ? null : ageKindOf(key);
      const field = kind === 'age' ? 'ageText' : 'dobText';
      // First wins: a second Age or Date of birth line never overwrites the first for the same record.
      if (kind && kvRecord && !kvRecord.ageClosed && !kvRecord[field]) kvRecord[field] = value;
      return;
    }
    if (label.kind === 'party') { setProposer(value, page, blockIndex); return; }
    if (section && !(label.kind === 'name' && label.insured)) {
      if (section.party === 'proposer' && label.kind === 'name') setProposer(value, page, blockIndex);
      return;
    }
    if (label.kind === 'name') {
      kvRecord = looksLikeName(value)
        ? { printedName: value, relationPrinted: null, pedText: '', sinceText: '', ageText: '', dobText: '', ageClosed: false, rowKey: `${page}:${blockIndex}:${lineIndex}`, page, blockIndex }
        : null;
      if (kvRecord) kvRecords.push(kvRecord);
    } else if (kvRecord && label.kind === 'relation' && kvRecord.relationPrinted === null) kvRecord.relationPrinted = value.trim();
    else if (kvRecord && label.kind === 'ped') kvRecord.pedText = value;
    else if (kvRecord && label.kind === 'since') kvRecord.sinceText = value;
  }

  function processLine(line, page, blockIndex, lineIndex) {
    const numbered = parseNumberedLine(line);
    if (numbered) {
      if (!section) acceptRow({ ...numbered, rowKey: `${page}:${blockIndex}:${lineIndex}`, page, blockIndex });
      return;
    }
    const pair = /^\s*([^:：]{1,70}?)\s*[:：]\s*(.*)$/.exec(line);
    if (pair) { processKeyValue(pair[1], pair[2], page, blockIndex, lineIndex); return; }
    const party = partyOfHeading(line);
    if (party) startSection(party);
    else if (isFillerLine(line)) return;
    else section = null;
    kvRecord = null;
  }

  for (const { page, blockIndex, block } of blocksOf(pages)) {
    if (block.tag === 'table') {
      kvRecord = null;
      processTable(tableRows(block.text), page, blockIndex);
    } else {
      block.text.split('\n').forEach((line, lineIndex) => { if (line.trim()) processLine(line, page, blockIndex, lineIndex); });
    }
  }

  for (const record of kvRecords) {
    if (record.relationPrinted) acceptRow(record);
  }

  // The same person printed twice (a premium table repeating names) is one member; the first row keeps its place and
  // only fills fields it lacks.
  const merged = new Map();
  for (const row of found) {
    const key = `${nameKey(row.printedName)}|${normalizeLabel(row.relationPrinted)}`;
    const existing = merged.get(key);
    if (!existing) merged.set(key, { ...row });
    else {
      existing.pedText ||= row.pedText;
      existing.sinceText ||= row.sinceText;
      existing.ageText ||= row.ageText;
      existing.dobText ||= row.dobText;
    }
  }
  let rows = [...merged.values()];
  if (rows.length > MAX_MEMBERS) { rows = rows.slice(0, MAX_MEMBERS); warnings.add('member_limit_reached'); }

  // A text line that prints a member's name before "Pre Existing Disease" attaches to that one member; no match or 2+ matches drops it.
  for (const { keyText, value } of pedLines) {
    const label = normalizeLabel(keyText);
    const cut = label.search(/pre ?existing/);
    const before = ` ${cut === -1 ? label : label.slice(0, cut)} `;
    const hits = rows.filter(row => { const key = nameKey(row.printedName); return wordsOf(key).length >= 2 && before.includes(` ${key} `); });
    if (hits.length === 1) hits[0].pedText = [hits[0].pedText, value].filter(Boolean).join('; ');
  }

  // The annexure adds detail by exact name only, and only when the name is unique among the members.
  for (const { nameKey: annexureName, details } of readAnnexureConditions(pages)) {
    const hits = rows.filter(row => nameKey(row.printedName) === annexureName);
    if (hits.length === 1 && !hits[0].details) hits[0].details = details;
  }

  // A separate medical-history table is matched by member number (or by name), never by row order. A member printed on several rows
  // has the rows joined first.
  const medicalByPerson = [];
  for (const entry of medical) {
    const same = medicalByPerson.find(item => (entry.memberNumber !== null && item.memberNumber === entry.memberNumber) || (entry.nameKey && item.nameKey === entry.nameKey));
    if (same) same.pedText = [same.pedText, entry.pedText].filter(Boolean).join('; ');
    else medicalByPerson.push({ ...entry });
  }
  for (const entry of medicalByPerson) {
    const target = rows.find(row => !row.pedMatched && (
      (entry.memberNumber !== null && row.memberNumber === entry.memberNumber)
      || (entry.nameKey && nameKey(row.printedName) === entry.nameKey)));
    if (target && !target.pedText) { target.pedText = entry.pedText; target.pedMatched = true; }
  }

  const members = rows.map(row => {
    let { ids, raw } = parseListedConditions(row.pedText);
    const details = row.details ?? [];
    // The annexure says "Pre Existing Disease" outright, so with no condition printed elsewhere each described item is a reading.
    if (!raw.length && details.length) {
      raw = details.map(detail => detail.text || detail.code);
      ids = [...new Set(raw.flatMap(conditionIdsOf))];
    }
    return {
      rowKey: row.rowKey,
      printedName: row.printedName,
      relationPrinted: row.relationPrinted,
      relation: mapPrintedRelation(row.relationPrinted),
      listedConditions: ids,
      listedConditionsRaw: raw,
      listedConditionsDetails: details,
      insuredSince: parseScheduleDate(row.sinceText),
      ageBand: ageBandOf(row.ageText, row.dobText, now),
      page: row.page,
      blockIndex: row.blockIndex,
    };
  });
  // A-F5 review: a newly readable table with no labelled proposer among its members (none printed, or one who is not insured) is the shape of a
  // proposer table merged with a dependants table. Fail safe: the holding stays unread as on origin/main, so the gate masks the whole document.
  if (riskyRead) {
    const proposerKey = proposer ? personKey(proposer.printedName) : null;
    if (!proposerKey || !members.some(member => personKey(member.printedName) === proposerKey)) {
      members.length = 0;
      warnings.add('proposer_not_member');
    }
  }
  if (!members.length) warnings.add('no_members_found');
  return { proposer, members, warnings: [...warnings] };
}
