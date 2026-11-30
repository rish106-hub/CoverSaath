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
// - A heading naming a nominee, agent, TPA or proposer guards the next table and the key-value lines after it, unless the
//   header itself says "insured" or "member".
// - A table without a header continues the previous member table only on the same or next page, with the same column
//   count, and only when the relation cell is a known relation word.
// - Key-value and numbered-line members need a relation, because a bare "Name: X" line is too common to trust.
// Pure: no I/O, no logging, input is never mutated. Warnings are codes only, never a printed name.
import { tableRows } from '../ai-analysis/eval-extractor.js';
import { isKnownRelationWord, mapPrintedRelation } from './relation-map.js';
import { parseListedConditions } from './condition-lexicon.js';

const SKIPPED_TAGS = new Set(['image', 'image-caption']);
const MAX_MEMBERS = 40;
const HEADER_SCAN_ROWS = 3;
const MAX_HEADING_WORDS = 7;

const normalizeLabel = text => String(text ?? '').toLowerCase().replace(/['’]/g, '').replace(/\(s\)/g, 's').replace(/[^a-z0-9]+/g, ' ').trim();
const wordsOf = normalized => (normalized ? normalized.split(' ') : []);

const NAME_LABELS = new Set([
  'name', 'full name', 'naam', 'insured', 'insured name', 'insured person', 'insured persons', 'insured persons name',
  'insured member', 'insured members', 'member', 'members', 'member name', 'name of insured', 'name of the insured',
  'name of insured person', 'name of the insured person', 'name of member', 'name of insured member',
]);
const NUMBER_LABELS = new Set(['sr no', 'sr', 's no', 'sl no', 'sno', 'serial no', 'serial number', 'member no', 'member number', 'member id', 'no', 'sr number']);
const BLOCKED_WORDS = new Set(['nominee', 'appointee', 'agent', 'tpa', 'broker', 'advisor', 'intermediary', 'hospital', 'employer']);

// Returns { kind, insured } for a header cell or a key, or null when the label means nothing here.
function classifyLabel(text) {
  const normalized = normalizeLabel(text);
  if (!normalized) return null;
  const words = wordsOf(normalized);
  if (words.some(word => BLOCKED_WORDS.has(word))) return null;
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
  const words = wordsOf(normalized);
  if (!words.length || words.length > MAX_HEADING_WORDS) return null;
  if (words.includes('insured') || words.includes('member') || words.includes('members') || words.includes('covered')) return null;
  if (words.includes('nominee') || words.includes('appointee')) return 'nominee';
  if (words.includes('tpa') || normalized.includes('third party')) return 'tpa';
  if (words.some(word => ['agent', 'broker', 'advisor', 'intermediary'].includes(word))) return 'agent';
  if (words.includes('proposer') || words.includes('policyholder') || normalized.includes('policy holder')) return 'proposer';
  return null;
}

// A key that ends in a colon with nothing after it is a section heading only when it is a bare party word ("Nominee:") or a party word
// plus Details, Information or Particulars. "Agent Code:", "Nominee Name:" or "TPA No:" are blank fields of a form, not headings:
// treating them as headings guarded the member table that followed and dropped every insured member.
const HEADING_SUFFIX_WORDS = new Set(['details', 'information', 'particulars']);
const BARE_PARTY_WORDS = new Set(['nominee', 'appointee', 'agent', 'tpa', 'proposer']);

function partyOfBlankKey(key) {
  const words = wordsOf(normalizeLabel(key));
  if (words.length === 2 && HEADING_SUFFIX_WORDS.has(words[1])) words.pop();
  return words.length === 1 && BARE_PARTY_WORDS.has(words[0]) ? partyOfHeading(words[0]) : null;
}

const NOT_A_NAME = new Set(['total', 'grand total', 'sub total', 'subtotal', 'name', 'none', 'nil', 'na', 'n a', 'not applicable']);

function looksLikeName(text) {
  const trimmed = String(text ?? '').trim();
  if (trimmed.length < 2 || trimmed.length > 80) return false;
  if (!/\p{L}{2}/u.test(trimmed) || /\d{3,}/.test(trimmed) || trimmed.includes(':')) return false;
  if (NOT_A_NAME.has(normalizeLabel(trimmed)) || isKnownRelationWord(trimmed)) return false;
  return true;
}

const nameKey = text => normalizeLabel(text);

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
export function extractInsuredMembers(pages) {
  const found = [];
  const medical = [];
  const warnings = new Set();
  let proposer = null;
  let section = null;
  // True once a key-value line followed the heading that set `section`: the heading then guards those lines, not a later table.
  let sectionHasKeyValueLines = false;
  let tableState = null;
  let kvRecord = null;
  let kvRecords = [];

  const setProposer = (printedName, page, blockIndex) => {
    if (!proposer && looksLikeName(printedName)) proposer = { printedName: printedName.trim(), page, blockIndex };
  };

  const acceptRow = ({ rowKey, printedName, relationPrinted, pedText = '', sinceText = '', memberNumber = null, page, blockIndex }) => {
    found.push({ rowKey, printedName: printedName.trim(), relationPrinted: String(relationPrinted ?? '').trim(), pedText, sinceText, memberNumber, page, blockIndex });
  };

  function readMemberRows(rows, firstRow, state, page, blockIndex, { strict }) {
    let accepted = 0;
    for (let rowIndex = firstRow; rowIndex < rows.length; rowIndex += 1) {
      const cells = rows[rowIndex];
      if (strict && cells.length !== state.columns) continue;
      const again = specFromRow(cells);
      if (again.name !== null && again.relation !== null) {
        state.spec = again;
        state.columns = cells.length;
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
      const known = isKnownRelationWord(relationPrinted);
      if ((strict || spec.roleOnly) && !known) continue;
      if (!relationPrinted.trim()) warnings.add('relation_missing');
      const numberCell = spec.number === null ? '' : (cells[spec.number] ?? '').trim();
      state.count += 1;
      acceptRow({
        rowKey: `${page}:${blockIndex}:${rowIndex}`, printedName, relationPrinted,
        pedText: spec.ped === null ? '' : (cells[spec.ped] ?? ''), sinceText: spec.since === null ? '' : (cells[spec.since] ?? ''),
        memberNumber: /^\d{1,3}$/.test(numberCell) ? String(Number(numberCell)) : String(state.count), page, blockIndex,
      });
      accepted += 1;
    }
    return accepted;
  }

  // Layouts (e) and the one-column-per-member variant: labels in column 1, one record per value column, a repeated name
  // label starts the next record.
  function readLabelFirstTable(rows, page, blockIndex, guard) {
    const kinds = rows.map(cells => classifyLabel(cells[0] ?? ''));
    const hasName = kinds.some(label => label?.kind === 'name');
    const hasRelation = kinds.some(label => label?.kind === 'relation');
    if (!hasName || !hasRelation) return false;
    const insuredLabel = kinds.some(label => label?.kind === 'name' && label.insured);
    // The heading guard is passed in: processTable has already cleared `section`, so reading it here would never see a party heading.
    if (guard && !insuredLabel) {
      if (guard === 'proposer') {
        const nameRow = rows.find(cells => classifyLabel(cells[0] ?? '')?.kind === 'name');
        if (nameRow) setProposer(nameRow[1] ?? '', page, blockIndex);
      }
      return true;
    }
    const columns = Math.max(...rows.map(cells => cells.length));
    for (let column = 1; column < columns; column += 1) {
      let record = null;
      const records = [];
      rows.forEach((cells, rowIndex) => {
        const label = kinds[rowIndex];
        const value = (cells[column] ?? '').trim();
        if (!label) return;
        if (label.kind === 'name') {
          record = { printedName: value, relationPrinted: '', pedText: '', sinceText: '', rowKey: `${page}:${blockIndex}:c${column}r${rowIndex}` };
          records.push(record);
        } else if (record && label.kind === 'relation') record.relationPrinted = value;
        else if (record && label.kind === 'ped') record.pedText = value;
        else if (record && label.kind === 'since') record.sinceText = value;
      });
      for (const item of records) {
        if (!looksLikeName(item.printedName)) continue;
        if (!item.relationPrinted) warnings.add('relation_missing');
        acceptRow({ ...item, memberNumber: null, page, blockIndex });
      }
    }
    return true;
  }

  function readMedicalTable(rows, page, blockIndex) {
    for (let headerIndex = 0; headerIndex < Math.min(HEADER_SCAN_ROWS, rows.length); headerIndex += 1) {
      const spec = specFromRow(rows[headerIndex]);
      if (spec.ped === null || spec.relation !== null || (spec.number === null && spec.name === null)) continue;
      for (const cells of rows.slice(headerIndex + 1)) {
        const number = spec.number === null ? '' : (cells[spec.number] ?? '').trim();
        medical.push({
          memberNumber: /^\d{1,3}$/.test(number) ? String(Number(number)) : null,
          nameKey: spec.name === null ? null : nameKey(cells[spec.name] ?? ''),
          pedText: cells[spec.ped] ?? '', page, blockIndex,
        });
      }
      return true;
    }
    return false;
  }

  function processTable(rows, page, blockIndex) {
    let guard = section;
    const guardKeptByKeyValueLinesOnly = sectionHasKeyValueLines;
    section = null;
    sectionHasKeyValueLines = false;
    let headerIndex = -1;
    let spec = null;
    for (let index = 0; index < Math.min(HEADER_SCAN_ROWS, rows.length); index += 1) {
      const candidate = specFromRow(rows[index]);
      if (candidate.name !== null && candidate.relation !== null) { headerIndex = index; spec = candidate; break; }
    }
    if (spec) {
      const titleParty = rows.slice(0, headerIndex).map(cells => partyOfHeading(cells.join(' '))).find(Boolean);
      // A nominee block printed as key-value lines is over once a member header table (name + relation, no party word) starts.
      if (guardKeptByKeyValueLinesOnly && !titleParty) guard = null;
      const party = titleParty ?? guard;
      if (party && !spec.insured) {
        if (party === 'proposer' && rows[headerIndex + 1]) setProposer(rows[headerIndex + 1][spec.name] ?? '', page, blockIndex);
        tableState = null;
        return;
      }
      // A header that yields nobody (an empty or junk table) must not replace the header a later page continues from.
      const next = { spec, columns: rows[headerIndex].length, page, count: 0 };
      if (readMemberRows(rows, headerIndex + 1, next, page, blockIndex, { strict: false }) > 0) tableState = next;
      return;
    }
    if (readMedicalTable(rows, page, blockIndex)) return;
    for (const cells of rows) {
      if (classifyLabel(cells[0] ?? '')?.kind === 'party' && cells[1]) setProposer(cells[1], page, blockIndex);
    }
    if (readLabelFirstTable(rows, page, blockIndex, guard)) { tableState = null; return; }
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
    // "Nominee Details:" is a heading that happens to end in a colon: the key names a blocked party and nothing follows it on the line,
    // so it guards the next table and key-value lines exactly like the same heading without the colon.
    const headingParty = value.trim() === '' ? partyOfBlankKey(key) : null;
    if (headingParty) { section = headingParty; sectionHasKeyValueLines = false; kvRecord = null; return; }
    if (section) sectionHasKeyValueLines = true;
    const label = classifyLabel(key);
    if (!label) return;
    if (label.kind === 'party') { setProposer(value, page, blockIndex); return; }
    if (section && !(label.kind === 'name' && label.insured)) {
      if (section === 'proposer' && label.kind === 'name') setProposer(value, page, blockIndex);
      return;
    }
    if (label.kind === 'name') {
      kvRecord = looksLikeName(value)
        ? { printedName: value, relationPrinted: null, pedText: '', sinceText: '', rowKey: `${page}:${blockIndex}:${lineIndex}`, page, blockIndex }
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
    section = partyOfHeading(line);
    sectionHasKeyValueLines = false;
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
    }
  }
  let rows = [...merged.values()];
  if (rows.length > MAX_MEMBERS) { rows = rows.slice(0, MAX_MEMBERS); warnings.add('member_limit_reached'); }

  // A separate medical-history table is matched by member number (or by name), never by row order.
  for (const entry of medical) {
    const target = rows.find(row => !row.pedMatched && (
      (entry.memberNumber !== null && row.memberNumber === entry.memberNumber)
      || (entry.nameKey && nameKey(row.printedName) === entry.nameKey)));
    if (target && !target.pedText) { target.pedText = entry.pedText; target.pedMatched = true; }
  }

  const members = rows.map(row => {
    const { ids, raw } = parseListedConditions(row.pedText);
    return {
      rowKey: row.rowKey,
      printedName: row.printedName,
      relationPrinted: row.relationPrinted,
      relation: mapPrintedRelation(row.relationPrinted),
      listedConditions: ids,
      listedConditionsRaw: raw,
      insuredSince: parseScheduleDate(row.sinceText),
      page: row.page,
      blockIndex: row.blockIndex,
    };
  });
  if (!members.length) warnings.add('no_members_found');
  return { proposer, members, warnings: [...warnings] };
}
