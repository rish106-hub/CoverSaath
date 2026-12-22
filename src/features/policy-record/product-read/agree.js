// Agreement for product term reads (TPR S1, W3 B2): turns the rows that survived checkRow (at most one per reader per term after dedupe) into
// W2 column rows. It exists because two independent readers giving the same anchored answer is the only signal the store keeps, and that
// signal must be counted per ROW (each row's agree_count is the number of readers that gave its own answer), never inflated by one reader
// repeating itself and never smoothed over a 2-against-1 split.
//
// Pure module: no I/O, no clock. The batch id is a hash of ids, so a rerun of one document always names the same batch.
import { createHash } from 'node:crypto';
import { GUARD_FLAGS, TERM_CATALOGUE_VERSION, TERM_READERS, validateTermRead } from '../../../contracts/policy-terms.js';

const canon = value => {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canon(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
};

// The W2 stores conditions as sorted "<key>=<canonical value>" strings.
const conditionStrings = conditions => Object.entries(conditions ?? {}).map(([key, value]) => `${key}=${canon(value)}`).sort();
const answerKeyOf = row => canon({ status: row.status, value: row.value, conditions: conditionStrings(row.conditions) });
const documentOrder = (a, b) => a.page_number - b.page_number || a.char_start - b.char_start;
const readerRank = reader => TERM_READERS.indexOf(reader);

const provenanceOf = row => ({
  fss_version_id: row.fss_version_id, document_sha256: row.document_sha256, page_number: row.page_number, page_sha256: row.page_sha256,
  quote: row.quote, char_start: row.char_start, char_end: row.char_end,
});

/** One row per reader per term: a reader that answers two different ways drops out (self_conflict); the same answer twice keeps the first in document order. */
function onePerReader(rows, dropped) {
  const kept = [];
  for (const reader of TERM_READERS) {
    const own = rows.filter(row => row.reader === reader).sort(documentOrder);
    if (own.length === 0) continue;
    const answers = new Set(own.map(answerKeyOf));
    if (answers.size > 1) {
      dropped.push({ reason: 'self_conflict', term_key: own[0].term_key, reader });
      continue;
    }
    own.slice(1).forEach(row => dropped.push({ reason: 'reader_duplicate', term_key: row.term_key, reader }));
    kept.push(own[0]);
  }
  return kept;
}

/** The group's shared figures: per-row agree_count, one trust, and the union of every row's guard flags in GUARD_FLAGS order. */
function figures(members) {
  const answers = members.map(answerKeyOf);
  const distinct = new Set(answers);
  const flags = GUARD_FLAGS.filter(flag => members.some(member => member.guard_flags.includes(flag)));
  return {
    trust: distinct.size > 1 ? 'conflicting' : 'extracted_unverified',
    flags,
    counts: answers.map(answer => answers.filter(other => other === answer).length),
  };
}

const failsW1 = (row, { trust, flags, count }) => !validateTermRead({
  term_key: row.term_key, status: row.status, trust, reader: row.reader, agree_count: count, guard_flags: flags, value: row.value, conditions: row.conditions, provenance: provenanceOf(row),
}).ok;

/**
 * Counts agreement for the rows of one document. `rows` are the { row } results of checkRow (flat rows with their reader).
 * Returns { groups: [{ termKey, rows, batch }], dropped, stats }; `rows` are W2 column rows ready for recordReads, `batch` is the write batch id.
 * The caller makes one recordReads call per group.
 */
export function agree(rows, { fssVersionId, documentSha256 }) {
  const dropped = [];
  const byTerm = new Map();
  for (const row of rows) {
    if (!byTerm.has(row.term_key)) byTerm.set(row.term_key, []);
    byTerm.get(row.term_key).push(row);
  }
  const batch = `ptr-${createHash('sha256').update(`${fssVersionId}\n${documentSha256}\n${TERM_CATALOGUE_VERSION}`).digest('hex').slice(0, 24)}`;
  const groups = [];
  for (const [termKey, termRows] of byTerm) {
    let members = onePerReader(termRows, dropped);
    let shared = null;
    // WHY a loop: a row that fails W1 under the group's figures leaves the group, and the figures of what is left change.
    for (;;) {
      if (members.length === 0) break;
      shared = figures(members);
      const failing = members.filter((member, index) => failsW1(member, { trust: shared.trust, flags: shared.flags, count: shared.counts[index] }));
      if (failing.length === 0) break;
      failing.forEach(member => dropped.push({ reason: 'group_revalidated', term_key: termKey, reader: member.reader }));
      members = members.filter(member => !failing.includes(member));
    }
    if (members.length === 0) continue;
    const columnRows = members.map((member, index) => {
      const conditions = conditionStrings(member.conditions);
      return {
        fss_version_id: fssVersionId, document_sha256: documentSha256, term_key: termKey, status: member.status, trust: shared.trust, reader: member.reader,
        agree_count: shared.counts[index], guard_flags: shared.flags, catalogue_version: TERM_CATALOGUE_VERSION, value_json: member.value,
        headline: shared.flags.length === 0 && conditions.length === 0, conditions, exceptions: [], scope_note: null,
        page_number: member.page_number, page_sha256: member.page_sha256, quote: member.quote, quote2: null, char_start: member.char_start, char_end: member.char_end,
      };
    }).sort((a, b) => readerRank(a.reader) - readerRank(b.reader));
    groups.push({ termKey, rows: columnRows, batch });
  }
  const stored = groups.flatMap(group => group.rows);
  const stats = {
    groups: groups.length,
    rows: stored.length,
    conflicting: groups.filter(group => group.rows[0].trust === 'conflicting').length,
    agree: { 1: stored.filter(row => row.agree_count === 1).length, 2: stored.filter(row => row.agree_count === 2).length, 3: stored.filter(row => row.agree_count === 3).length },
    dropped: dropped.reduce((counts, item) => ({ ...counts, [item.reason]: (counts[item.reason] ?? 0) + 1 }), {}),
  };
  return { groups, dropped, stats, batch };
}
