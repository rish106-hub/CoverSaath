// Policy digest (ADR 0040, W2 spec A1 to A4): line ids, the conflict rule and the markdown render. Pure; code writes every label, heading and id.
// The model only supplies statement, topic, quote and ref; it never writes section 16 and never decides a conflict.
import { createHash } from 'node:crypto';
import { squash } from '../chat-answer-guard/index.js';
import { extractNumbers, isGrounded, toCanonicalValues } from '../chat-answer-guard/number-normaliser.js';
import { INSURER_UNCHECKED_LABEL } from '../insurance-rules/fact-source-label.js';
import { DIGEST_SECTIONS, OPEN_QUESTIONS_HEADING, sectionByKey } from './page-router.js';

export { DIGEST_FACT_GROUP, DIGEST_GROUPS, DIGEST_GROUP_TERMS, DIGEST_PERSONAL_VALUE_KEYS, DIGEST_SECTIONS, LIMITS, OPEN_QUESTIONS_HEADING, dropPage, groupForFactKey, insurerRef, planCalls, routePages, routeText, scoreGroup, sectionByKey, sectionsOfGroup } from './page-router.js';
export { DROP_REASONS, OWN_DOCUMENT_CLAIM, dropReason, mergeDropped, validateLines } from './line-validator.js';

// FOR LEGAL REVIEW: reader-facing wording below is draft, never final.
export const DIGEST_TITLE = '# Policy digest';
export const DIGEST_NOTICE = "Summary built by a model from your policy document and the insurer's wording. Each line carries the source, page and quote it rests on. Not checked. (Draft wording, FOR LEGAL REVIEW.)";
export const OWN_LABEL = 'From your policy document, not checked';
export const LABELS = Object.freeze({ own_pdf: OWN_LABEL, insurer_wording: INSURER_UNCHECKED_LABEL });
export const EMPTY_SECTION_LINE = '- Not stated in either source. [unknown]';
export const NOT_BUILT_LINE = '- Not built. [unknown]';
export const NO_OPEN_LINE = '- Nothing open. [none]';
export const HOUSEHOLD_CONFLICT_NOTE = ' (general product text for the plan; your document states a different value)';
// A4: topics that describe this household's plan; a differing own value wins as the first line shown.
export const HOUSEHOLD_TOPICS = Object.freeze(['sum_insured', 'plan_option', 'policy_type', 'family_floater', 'deductible', 'copay', 'zone_copay', 'room_category', 'optional_cover', 'variant']);

// Section 16 wording for an open memory conflict of the holding (collate, ADR 0032). FOR LEGAL REVIEW: reader-facing wording is draft, never final.
export const openConflictLine = label => `${label} Not settled: two readings disagree, see the conflicts to resolve. [unknown]`;

export const topicLabel = topic => { const text = String(topic).replace(/_/g, ' '); return text.charAt(0).toUpperCase() + text.slice(1); };

/** A2: dl_ plus the first 16 hex characters of sha256(holdingId:sectionKey:source:sourceRef:page:squash(quote)). Stable when the evidence is the same. */
export function lineIdFor({ holdingId, section, source, sourceRef, page, quote }) {
  return `dl_${createHash('sha256').update(`${holdingId}:${section}:${source}:${sourceRef}:${page}:${squash(quote)}`).digest('hex').slice(0, 16)}`;
}

/**
 * Turns validateLines().kept entries into digest lines: adds `lineId` and the original order `seq`.
 */
export function withLineIds(holdingId, lines) {
  return lines.map((line, seq) => ({
    ...line, seq, sourceRef: line.sourceRef ?? line.ref, documentId: line.documentId ?? null, versionId: line.versionId ?? null,
    lineId: lineIdFor({ holdingId, section: line.section, source: line.source, sourceRef: line.sourceRef ?? line.ref, page: line.page, quote: line.quote }),
  }));
}

const numbersOf = line => toCanonicalValues(extractNumbers(line.quote));
const sameNumbers = (a, b) => a.every(number => isGrounded(number, b)) && b.every(number => isGrounded(number, a));
const differs = (a, b) => a.length > 0 && b.length > 0 && !sameNumbers(a, b);

/**
 * A4 conflict rule, decided by code. Returns { lines, conflicts }: lines get `conflictNote` where a household-specific topic differs; conflicts are
 * section 16 entries { topic, section, text }. No line is ever dropped. Lines of one topic are compared by their quote numbers (canonical).
 */
export function applyConflictRule(lines) {
  const conflicts = [];
  const noted = new Set();
  const topics = [...new Set(lines.map(line => line.topic))];
  for (const topic of topics) {
    const group = lines.filter(line => line.topic === topic);
    const section = sectionByKey(group[0].section);
    const own = group.filter(line => line.source === 'own_pdf');
    const insurer = group.filter(line => line.source !== 'own_pdf');
    if (HOUSEHOLD_TOPICS.includes(topic)) {
      if (own.length === 0 || insurer.length === 0) continue;
      const ownPool = own.flatMap(numbersOf);
      const differing = insurer.filter(line => differs(ownPool, numbersOf(line)));
      if (differing.length === 0) continue;
      for (const line of differing) noted.add(line.lineId);
      conflicts.push({ topic, section: section.key, text: `Conflict: ${topicLabel(topic)}. Your document and the insurer's wording differ; see ${section.heading}.` });
    } else {
      const pools = group.map(numbersOf).filter(pool => pool.length > 0);
      const anyDiffer = pools.some((pool, index) => pools.slice(index + 1).some(other => differs(pool, other)));
      if (anyDiffer) conflicts.push({ topic, section: section.key, text: `Conflict: ${topicLabel(topic)}. Two printed values; check the pages cited.` });
    }
  }
  return { lines: lines.map(line => (noted.has(line.lineId) ? { ...line, conflictNote: HOUSEHOLD_CONFLICT_NOTE } : line)), conflicts };
}

const sourceRank = line => (line.source === 'own_pdf' ? 0 : 1);
const byOrder = (a, b) => sourceRank(a) - sourceRank(b) || a.page - b.page || a.seq - b.seq;

export function renderLine(line) {
  return `- ${line.statement}${line.conflictNote ?? ''} (${LABELS[line.source]}) Quote: "${line.quote}" [${line.source}, p.${line.page}] ^${line.lineId}`;
}

/**
 * A1/A2 render. `lines`: digest lines (withLineIds). `sectionsBuilt`: keys of the sections whose call group succeeded (others read "Not built").
 * `openConflicts`: already worded lines for open memory_conflicts of the holding (collate, ADR 0032), added to section 16 by the caller's wording.
 * Returns { markdown, lineIndex, conflicts } with the line index in render order. Own lines first, then insurer lines, each by page.
 */
export function renderDigest({ lines, sectionsBuilt, openConflicts = [] }) {
  const built = new Set(sectionsBuilt);
  const { lines: marked, conflicts } = applyConflictRule(lines);
  const out = [DIGEST_TITLE, '', DIGEST_NOTICE, ''];
  const lineIndex = [];
  const indexOf = line => lineIndex.push({
    id: line.lineId, section: line.section, sub: line.sub ?? null, topic: line.topic, source: line.source, sourceRef: line.sourceRef,
    documentId: line.documentId ?? null, versionId: line.versionId ?? null, page: line.page, quote: line.quote, statement: line.statement, status: 'extracted_unverified',
  });
  for (const entry of DIGEST_SECTIONS) {
    out.push(`## ${entry.heading}`);
    const own = marked.filter(line => line.section === entry.key).sort(byOrder);
    if (!built.has(entry.key)) out.push(NOT_BUILT_LINE);
    else if (own.length === 0) out.push(EMPTY_SECTION_LINE);
    else if (!entry.subs) for (const line of own) { out.push(renderLine(line)); indexOf(line); }
    else {
      for (const line of own.filter(item => !item.sub)) { out.push(renderLine(line)); indexOf(line); }
      for (const { sub, heading } of entry.subs) {
        const group = own.filter(item => item.sub === sub);
        if (group.length === 0) continue;
        out.push(`### ${heading}`);
        for (const line of group) { out.push(renderLine(line)); indexOf(line); }
      }
    }
    out.push('');
  }
  out.push(`## ${OPEN_QUESTIONS_HEADING}`);
  const open = [
    ...conflicts.map(item => `- ${item.text}`),
    ...openConflicts.map(text => `- ${text}`),
    ...DIGEST_SECTIONS.filter(entry => built.has(entry.key)).flatMap(entry => entry.topics.filter(topic => !marked.some(line => line.topic === topic)).map(topic => `- ${topicLabel(topic)} [unknown]`)),
  ];
  out.push(...(open.length > 0 ? open : [NO_OPEN_LINE]), '');
  return { markdown: out.join('\n'), lineIndex, conflicts };
}
