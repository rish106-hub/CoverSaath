import { RESIDUAL_FRAME, WEAK, clearsFocusFloor, clearsRelevanceFloor, contentTerms, isExclusionText, isNoisyWindow, relevanceRank } from '../../features/insurance-rules/clause-answer.js';
import { containsContactValue, containsIdentifier } from '../../features/chat-answer-guard/index.js';
import { insurerPackWindows, insurerWindowBlocked, readInsurerPack } from './policy-evidence-service.js';
import { signatureFor } from './reference-data-port.js';

// Insurer wording for chat v1: lines of the cached FSS pack pages of the version a holding is linked to (holding_fss_links), for a
// question the person's own documents did not answer. Read only, deterministic, no model, nothing stored, never embedded and never put into
// memory_chunks (migration 053 keeps own_pdf only). Every line is the RAW cached pack text (a quote cut from it is exact against the pack), kept
// only when it clears the question's relevance floor and holds no contact value, identifier or identity label (the passages route's filters).
// `mode: 'ranked'` (chat model input) skips the floor and ranks every pack window by IDF-weighted question-term overlap; each item then carries `floor` (does it clear the floor).
// A product UIN value is cut out of every window, and a heading-only exclusion line is joined to the rule after it (T9).
// The caller labels it by tier ("From the insurer's wording, not checked", FOR LEGAL REVIEW) and never calls it the household's own document.
//
// Scope: household and holding. The link must be of this household, the holding must exist in it, and its document must still be readable
// (current document_processing grant); a revoked household has no holding, no link and no cached facts left to read through.

const MAX_HOLDINGS = 5;
// Plan names are read for every holding a chat turn can span (chat's own MAX_HOLDINGS), not only the few whose wording is read.
const PLAN_NAME_HOLDINGS = 20;
const LINE_MAX = 600;
// Lines that clear the floor are collected (up to this many per pack) and ranked, so the best lines win, not the first ones printed.
const CANDIDATES_MAX = 60;
// R28-2: a query word added by the lay expansion (not in the question itself) scores at this share of its idf, so a line holding only lay words never
// outranks a line holding the question's own words.
const LAY_TERM_WEIGHT = 0.5;
// T9: heading-only residue of the IRDAI standard exclusion list ("c. 30-day waiting period: Code – Excl03"): the Excl code token and at most five
// other words. It is joined to the rule sentence that follows it (insurerPackWindows carry), so it never takes a ranked slot alone.
const EXCL_CODE = /\bCode\s*[–-]\s*Excl\s*\d+\s*:?/giu;
const HAS_EXCL_CODE = /\bCode\s*[–-]\s*Excl\s*\d+/iu;
const ITEM_LABEL = /^\s*\(?(?:[a-z]|[ivx]{1,4}|\d{1,2})[.)]\s+/iu;
export function isHeadingResidue(line) {
  const text = String(line ?? '').replace(/\s+/g, ' ').trim();
  if (!HAS_EXCL_CODE.test(text)) return false;
  const rest = text.replace(EXCL_CODE, ' ').replace(ITEM_LABEL, '').trim();
  return rest.split(' ').filter(word => /[\p{L}\p{N}]/u.test(word)).length < 6;
}

// T9: an IRDAI product UIN value (same shape as PRODUCT_UIN in privacy-evidence-gate.js) never leaves linesFor. The insurer page footer
// ("UIN: <plan> - <UIN>") is joined into rule windows by sentenceWindows, so a window holding one is cut at the value, and each piece is re-checked
// with the same filters. The pieces are exact substrings of the window.
const PRODUCT_UIN = /\b[A-Za-z]{5,10}\d{5}V\d{6}\b/u;
const PRODUCT_UIN_SPLIT = /\b[A-Za-z]{5,10}\d{5}V\d{6}\b/gu;
function packWindows(body, keep, limit, minLength = 20, scheduleRefs = false) {
  const out = [];
  for (const hit of insurerPackWindows({ body, match: line => line.length >= minLength, limit: 5000, carry: isHeadingResidue, scheduleRefs })) {
    const pieces = PRODUCT_UIN.test(hit.line) ? hit.line.split(PRODUCT_UIN_SPLIT).map(piece => piece.trim()) : [hit.line];
    for (const line of pieces) if (keep(line) && !insurerWindowBlocked(line, { scheduleRefs })) { out.push({ ...hit, line }); if (out.length === limit) return out; }
  }
  return out;
}
// Ranked mode: per-pack window terms and document frequencies, cached by version and the body's own signature, so a rewritten or backfilled
// pack under the same packVersion is re-read (small, oldest dropped first).
const RANK_CACHE_MAX = 16;
const rankCache = new Map();
// T3.10 (A, C) ranked-mode structure of a pack, from every unblocked window in reading order (noisy ones included, so headings and short rows are seen):
// - heading: a numbered clause or section title ("1.1. Notification of a Claim"); its terms are the context of every window after it until the next one;
// - lead-in: a window that introduces a list or table (ends ":" or ";", or says "as follows", "as under", "table below", "following"); the rows after it
//   (item-labelled or short) take its terms as context, and when any row is too short to stand alone today, the lead-in and its rows become one extra
//   block window (same page, at most LINE_MAX), so "a. Aggregate Deductible b. Base Sum Insured ..." can be ranked as one line;
// - conditional: a window that names another plan of the same product family ("Alpha Lite plan" when the product is "my Alpha Secure") or sits in an
//   add-on list ("offers following Add on Covers:"), or a line that scopes itself to a named optional benefit ("under this benefit") printed after an
//   optional-benefits title on the same page (P7). It is still sent, but chat labels it as another plan's or an add-on's text (FOR LEGAL REVIEW).
// - addOn (FIX-GR002): the narrowest add-on part of conditional (a labelled row of a list whose lead says its rows are add-ons, as in "offers
//   following Add on Covers:"; never a plan name, an add-on heading's scope, a later row of another label kind, a block that joins one, or a line that only
//   names a rider itself), so code can tell an add-on's cover line
//   from another plan's. The clause verdict reads it: an add-on line is the optional cover a buy-back exclusion names, not a conflict.
// Context terms add CTX_WEIGHT of their score; the window's own text, page and chunk are unchanged, so a quote cut from it stays exact.
const HEADING = /^(?:\d+(?:\.\d+)*\.?\s+[A-Z]|section\s+[a-z]\b)/i;
const LEAD_IN = /[:;]\s*$|\bas\s+(?:follows|under)\b|\btable\s+below\b|\bfollowing\b/i;
const ADD_ON = /\badd[-\s]?ons?\b|\briders?\b/i;
// FIX-GR002: a list lead that says its rows are add-ons ("offers following Add on Covers:"), not one that only names an add-on ("irrespective of any
// add-on opted:").
const ADD_ON_LIST = /\badd[-\s]?on\s+(?:covers?|benefits?)\b|\b(?:optional\s+)?riders?\s+(?:available|offered)\b/i;
const PLAN_NAME = /\b((?:[A-Z][\w+]*\s+){0,3}[A-Z][\w+]*)\s+plan\b/g;
const CTX_WEIGHT = 0.5;
// #513 R4-A: a window whose clause heading names the question's topic term (the query term rarest in the pack, "ayush" in "Is Ayurvedic
// treatment covered?") and that holds the term itself gets HEADING_TOPIC_WEIGHT x that term's idf, not length-normalised, so a long benefit
// sentence under "1.8 AYUSH Treatment" can outrank short rows elsewhere. WHY the window must hold the term too: a heading's scope runs to the next
// heading, so its later rows (claim steps, limits) are not about the topic. WHY two or more query terms: with one term ("room rent") every candidate
// holds it, so the boost only sorts by section title and lifted an optional "Modification of Room Rent" cover over the base-plan room rent row.
// Rejected: a penalty on definition lines, which reads wording style.
const HEADING_TOPIC_WEIGHT = 1;
// P7: an optional-benefit section title ("5. Optional Benefits", "D. OPTIONAL COVERS", "Optional Benefit:"), as the whole window or an all-caps lead.
const OPTIONAL_TITLE = line => /^\W*(?:(?:\d+(?:\.\d+)*|[A-Z])[.)]?\s+)?optional\s+(?:benefits?|covers?|add[-\s]?ons?)\s*[:–-]?\s*$/i.test(line)
  || /^\W*(?:(?:\d+(?:\.\d+)*|[A-Z])[.)]?\s+)?OPTIONAL\s+(?:BENEFITS?|COVERS?)\b/u.test(line);
// Only a line that scopes itself to the benefit ("under this benefit", "this cover") is marked; base text in the other column of the same page is not.
const OPTIONAL_DEICTIC = /\bthis\s+(?:optional\s+)?(?:benefit|cover|add[-\s]?on)\b/i;
const OPTIONAL_CLOSE = line => isHeadingWindow(line) && /\bexclusions?\b|\bgeneral\s+(?:terms|conditions)\b|\bclaims?\s+(?:procedure|process)\b|\bdefinitions?\b|\b(?:basic|base)\s+(?:benefits?|covers?)\b|^section\s+[a-z]\b/i.test(line);
// A block never holds a phone, address or web value (an ombudsman or contact list): any 4+ digit run or a URL drops it.
const BLOCK_VALUE = /\d{4,}|\d{3}\s\d{4}|https?:|www\./i;
const labelKind = line => { const m = /^\s*(?:(\(?[ivx]{1,4}[.)])|(\(?[a-z][.)])|(\d{1,2}\.(?!\d))|(option\s+\d+)|([-*\u2022\u25aa]))\s/i.exec(line); return m ? m.findIndex((g, i) => i > 0 && g) : null; };
// A3 (ranked only): wording words that say the same as a plain question word. Added to a window's ranking terms, never to its text.
const WORDING_ALIASES = [[/^sequenc/, 'order'], [/^utili[sz]/, 'used']];
const wordsOf = text => String(text ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/).filter(Boolean);
// I513-Q03: a "List of ...:" lead-in ("f. List of specific diseases/procedures:") whose numbered rows are short ("9. Cataracts,"). Today a lead this
// short is not a window, so it never opens a list, and its numbered rows read as headings, so the rows are never read. A "List of" lead (label
// removed, ends with a colon, no number, at most 12 words) now opens a list even when short (3 words or more); its rows are joined into one block
// window (same page, LINE_MAX), exactly as a long lead-in's are. WHY "List of" only: other short colon lines ("The following are excluded:", footers
// ending "UIN:", "Districts of ...:") opened junk blocks across two-column pages. Topic-neutral: no scoring change.
const LIST_OF_LEAD_WORDS = { min: 3, max: 12 };
const listOfLead = line => {
  const text = String(line ?? '').trim();
  if (!/:\s*$/.test(text) || text.length > 120) return false;
  const body = text.replace(/^\s*\(?(?:[a-z]|[ivx]{1,4}|\d{1,2}(?:\.\d{1,2})*)[.)]\s+/i, '');
  if (/\d/.test(body) || !/^list\s+of\s/i.test(body)) return false;
  const words = body.split(/\s+/).filter(word => /\p{L}{2,}/u.test(word));
  return words.length >= LIST_OF_LEAD_WORDS.min && words.length <= LIST_OF_LEAD_WORDS.max;
};
// I513-Q03b: the lead-in that gives a "List of" list its wait ("a. Expenses related to the treatment of the listed conditions ... shall be excluded until
// the expiry of 24 months of continuous coverage ..."). It is printed a few lines above the list, so the block window that holds the list rows never
// held the duration. A block of a "List of" list now starts with that line when it is on the same page, after the same heading (no heading between),
// names listed or specified conditions, prints a duration after "excluded until the expiry of" or "waiting period of", and is not the pre-existing
// disease wait; and only when the lead, the list lead-in and every row fit in one window (LINE_MAX). Otherwise the block is as before.
const LIST_WAIT_DURATION = /\b(?:excluded\s+until\s+the\s+expiry\s+of|waiting\s+period\s+of)\s+\d{1,2}(?:\s*\/\s*\d{1,2})?\s*(?:months?|years?)\b/i;
const listWaitLead = line => LIST_WAIT_DURATION.test(line) && /\blisted\b|\bspecified\b|\bspecific\b/i.test(line) && !/\bpre-?\s?existing\b/i.test(line);
// #623 review: any clause that states its own wait or duration ("covered only after 48 months", "a waiting period of 36 months", "from day one") is a new
// wait lead: the wait lead-in open above it no longer applies to the rows that follow it.
// #623 round 2: a short labelled line that names the specific-disease list ("f. List of specific disease/procedures -", "vi. List of specific
// diseases/procedures is provided below:"), with or without the colon a "List of" list lead needs. Any other list ("List of day care procedures",
// "List of non-payable items") never reopens a wait lead. The label is optional (a chunk can start after it) and "L ist" is read as "List" (the OCR
// of some wordings splits a word after its first capital: "E xpenses", "T reatment").
const NAMES_LIST = line => /^\s*(?:\(?(?:[a-z]|[ivx]{1,4}|\d{1,2})[.)]\s+)?l\s?ist\s+of\s+(?:specific|specified)\s+diseases?\b/i.test(line) && String(line).length <= 160 && !/\d{2}/.test(line);
// The standard accident carve-out of a wait clause ("This exclusion shall not be applicable for claims arising due to an Accident (covered from day 1)")
// belongs to the wait lead-in above it: it is never a new wait lead.
// The label of a wait lead-in: its own, or the item label printed inside it before "Expenses" ("Specified disease/procedure waiting period
// (Code- Excl02) a. Expenses related to ..."), so "b. In case of enhancement ..." after it is read as its sibling.
// itemLabelKind reads only the label printed right before "Expenses" (at the start or inside the line), never a heading number joined to the line.
const itemLabelKind = line => { const m = /(?:^|\s)(\(?(?:[ivx]{1,4}|[a-z])[.)])\s+expenses\b/i.exec(line); return m ? labelKind(`${m[1]} x`) : null; };
const leadLabelKind = line => labelKind(line) ?? itemLabelKind(line);
const ACCIDENT_CARVE_OUT = /\bnot\s+be\s+applicable\s+(?:for|to)\s+(?:claims?|treatment)\s+arising\s+(?:due\s+to|out\s+of|from)\s+(?:an?\s+)?accident/i;
const NEW_WAIT_LEAD = /\b(?:after|until|upon\s+completion\s+of)\s+(?:the\s+(?:expiry|completion|end)\s+of\s+)?\d{1,2}(?:\s*\/\s*\d{1,2})?\s*(?:months?|years?)\b|\bwaiting\s+period\s+of\s+\d{1,2}\b|\b\d{1,2}\s*(?:months?|years?)\s+waiting\s+period\b|\bfrom\s+(?:day\s+(?:one|1)|the\s+first\s+day)\b|\bday\s+one\b/i;
// R28-3: a list whose own lead states the wait. Two printed shapes:
// - a lead-in that prints a duration and introduces rows ("A waiting period of 24 months shall apply to the treatment of the following ...:");
// - a short labelled sub-heading that is only a duration ("i. 24 Months waiting period") with numbered rows under it.
// Its rows are joined after the lead into block windows of whole rows (each at most LINE_MAX, the lead repeated), so every row read keeps the wait.
// Never the pre-existing disease wait. A lead without a duration (an unrelated "The following are covered:") carries no wait.
const NOT_PED = line => !/\bpre-?\s?existing\b|\bPED\b/i.test(line);
const DURATION_WAIT = /\b\d{1,2}(?:\s*\/\s*\d{1,2})?\s*(?:months?|years?)\s+waiting\s+period\b/i;
const WAIT_SUBHEAD = /^\s*(?:\(?(?:[a-z]|[ivx]{1,4}|\d{1,2})[.)]\s*\d{1,2}\s*(?:months?|years?)\s+waiting\s+period\s*:?|\d{1,2}\s*(?:months?|years?)\s+waiting\s+period\s*:)\s*$/i;
const ownWaitLead = (line, short) => NOT_PED(line) && (WAIT_SUBHEAD.test(line) || (!short && LEAD_IN.test(line) && /[:;]\s*$/.test(line) && (LIST_WAIT_DURATION.test(line) || DURATION_WAIT.test(line))));
// The line reader can join the last row of one wait list and the next sub-heading ("20. Internal Congenital Anomalies ii. 36 Months waiting
// period"). For the structure pass only, such a labelled row is read as the row and the sub-heading (two exact pieces of the window).
const WAIT_SUBHEAD_TAIL = /\s(\(?(?:[a-z]|[ivx]{1,4})[.)]\s*\d{1,2}\s*(?:months?|years?)\s+waiting\s+period\s*:?)\s*$/i;
function splitWaitTail(hit) {
  const tail = WAIT_SUBHEAD_TAIL.exec(hit.line);
  if (!tail) return [hit];
  const head = hit.line.slice(0, tail.index).trim();
  return labelKind(head) !== null ? [{ ...hit, line: head }, { ...hit, line: tail[1].trim() }] : [hit];
}
// Fail-safe: the block ends before the first row that is unlabelled (column text or a note the reader put between rows) or that itself prints a
// wait or a duration ("... ii.2 Years Waiting Period", "after 36 months", which may start another wait group the reader did not split off); that
// row and every later row keep today's reading (no wait joined).
const OTHER_WAIT = /\bwaiting\s+period\b|\b\d{1,2}\s*(?:months?|years?)\b/i;
function ownWaitChunks(lead, rows) {
  const chunks = [];
  let text = lead;
  for (const row of rows) {
    if (labelKind(row.line) === null || OTHER_WAIT.test(row.line)) break;
    if (`${lead} ${row.line}`.length > LINE_MAX) continue;
    if (`${text} ${row.line}`.length > LINE_MAX) { chunks.push(text); text = lead; }
    text = `${text} ${row.line}`;
  }
  if (text !== lead) chunks.push(text);
  return chunks;
}
// I513-Q03c: the line reader joins short list rows printed one under another into one line ("i. Pancreatitis ... ii. Cataract, glaucoma ...
// iii. ..."), so a "List of" block can hold one row with many items, and the lead-in, list lead and rows can pass LINE_MAX (E06: 602 characters).
// The joined rows are split back into their printed items only at roman labels that count up from "i." with no gap; any other text keeps today's
// block. Each packed window then holds the wait lead-in, the list lead and whole items in page order, so every item read keeps its wait.
const ROMAN = ['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x', 'xi', 'xii', 'xiii', 'xiv', 'xv', 'xvi', 'xvii', 'xviii', 'xix', 'xx'];
function romanItems(rows) {
  const items = rows.flatMap(row => row.line.split(/\s+(?=\(?[ivx]{1,5}[.)]\s)/i));
  const labels = items.map(item => /^\s*\(?([ivx]{1,5})[.)]\s/i.exec(item)?.[1]?.toLowerCase() ?? null);
  return items.length >= 2 && labels.every((label, i) => label === ROMAN[i]) ? items : null;
}
function waitChunks(waitLine, leadLine, items) {
  const head = `${waitLine} ${leadLine}`;
  const chunks = [];
  let text = head;
  for (const item of items) {
    if (`${head} ${item}`.length > LINE_MAX) return null;
    if (`${text} ${item}`.length > LINE_MAX) { chunks.push(text); text = head; }
    text = `${text} ${item}`;
  }
  chunks.push(text);
  return chunks;
}
const isHeadingWindow = line => HEADING.test(line) && line.split(/\s+/).length <= 9 && !/[.;]\s*$/.test(line);
function otherPlanNames(line, productWords) {
  const names = [];
  for (const [, name] of String(line).matchAll(PLAN_NAME)) {
    const words = wordsOf(name);
    // A line that names the product's own plan applies to it, whatever other plans it also names.
    if (words.length > 0 && words.every(word => productWords.has(word))) return [];
    if (words.some(word => productWords.has(word)) && words.some(word => !productWords.has(word))) names.push(contentTerms(words.filter(word => !productWords.has(word)).join(' ')));
  }
  return names;
}
const VARIANT_LABEL_G = /\b([A-Z][\w-]*(?:\s+[A-Z][\w-]*){0,3})\s*\(([A-Z]|[IVX]{1,3}|\d)\)|\b(Plan|Variant|Option)\s+([A-Z]|[IVX]{1,3}|\d)\b(?!\s*[:.]?\s*\d)/g;
// R29-2: a wait-list row is a list item printed under a wait lead-in on the same page ("a. ... the below listed Conditions ... shall be excluded until
// the expiry of 24 months ..." then "xii. Cataract, Glaucoma ..."). A row is a labelled line, a line that prints a roman item label inside it (the
// line reader joins short rows), or a row of an open list. The row's wait is open from the lead-in until a heading, a page change, a new standard
// exclusion code or a wait sub-heading. WHY structure, not word rarity: R28-4 kept the rarest question word and story words won ("expecting",
// "prefers", "bear"); a story word is never an item of a wait list, a disease or procedure name is.
const INLINE_ITEM = /(?:^|\s)\(?[ivx]{1,5}[.)](?![a-z]\.)\s*\p{L}/iu;
// R29-2: words that never name a wait-list row's topic: frame words (WEAK) and who/when words of a value question (RESIDUAL_FRAME), with stems.
const ROW_SKIP = new Set([...WEAK, ...RESIDUAL_FRAME].flatMap(word => [word, ...contentTerms(word)]));
function rankedPack(key, body) {
  const cached = rankCache.get(key);
  if (cached) return cached;
  const match = line => line.length >= 20 && line.length <= LINE_MAX && !isNoisyWindow(line) && !containsContactValue(line) && !containsIdentifier(line);
  const productWords = new Set(wordsOf(body?.product?.productName));
  // Structure pass: every unblocked window, short rows too (min length 1), so a list's "b. Base Sum Insured" row is seen.
  const all = packWindows(body, () => true, 10000, 1, true);
  // R28-3: the structure pass reads a row joined to the next wait sub-heading as two pieces (splitWaitTail); `all` itself is unchanged.
  const flow = all.flatMap(splitWaitTail);
  // Page boilerplate (a line printed on three or more pages: header, footer) never takes a heading's or lead-in's context.
  const seen = new Map();
  for (const { line } of flow) seen.set(line, (seen.get(line) ?? 0) + 1);
  const windows = [];
  let heading = null;
  let list = null;
  let optional = null;
  let waitLead = null;
  let rowWait = null;
  // #623 review: the wait lead a "List of" list's rows are marked with. Same as waitLead, but closed by a new wait or duration lead or a non-wait list.
  let rowListWait = null;
  const flushBlock = () => {
    if (list && list.waitOwn && list.rows.length > 0) {
      for (const chunk of ownWaitChunks(list.lead.line, list.rows)) {
        if (!BLOCK_VALUE.test(chunk) && !containsContactValue(chunk) && !containsIdentifier(chunk) && !insurerWindowBlocked(chunk, { scheduleRefs: true })) {
          windows.push({ hit: { ...list.lead, line: chunk }, block: true, leadSize: new Set(contentTerms(list.lead.line)).size, conditional: list.conditional, addOn: false, waitRow: { lead: null } });
        }
      }
      list = null;
      return;
    }
    // I513-Q03c: a "List of" list with a wait lead-in whose rows the line reader joined into long lines ("i. ... ii. ...") also makes a block.
    if (list && list.rows.length > 0 && (list.rows.some(row => !match(row.line)) || (list.waitLead && romanItems(list.rows) !== null))) {
      let text = list.lead.line;
      const joined = [];
      for (const row of list.rows) { if (row.page !== list.lead.page || `${text} ${row.line}`.length > LINE_MAX) break; text = `${text} ${row.line}`; joined.push(row); }
      // I513-Q03b: the list's wait lead-in goes first only when every row still fits; the text stays the printed lines in page order.
      // WHY two labelled rows: a lead-in that only opens a table printed elsewhere ("List ... is provided below: Illnesses") holds no condition to tie.
      const withWait = list.waitLead && joined.length === list.rows.length && joined.filter(row => labelKind(row.line) !== null).length >= 2 ? `${list.waitLead.line} ${text}` : null;
      if (withWait && withWait.length <= LINE_MAX) text = withWait;
      // I513-Q03c: when that rule does not fire, a wait lead-in over joined roman items (every row read) is packed into windows of whole items.
      const items = list.waitLead && text !== withWait && joined.length === list.rows.length ? romanItems(joined) : null;
      const chunks = items ? waitChunks(list.waitLead.line, list.lead.line, items) : null;
      // FIX-GR002: a joined add-on block is add-on text only when every labelled row it joins has the list's row label kind and every other row is
      // short ("Notes:"); an "a. We will cover ..." line after the add-on rows keeps the block a plain conditional one.
      const addOn = list.addOn === true && joined.every(row => { const rowKind = labelKind(row.line); return rowKind === null ? !match(row.line) : rowKind === list.rowKind; });
      // R29-2: a block that starts with the list's wait lead-in is a wait-list row that carries its own lead.
      const waitBlock = list.waitLead && list.rowWaitLead === list.waitLead && (chunks !== null || text === withWait) ? { waitRow: { lead: null } } : {};
      for (const chunk of chunks ?? [text]) {
        if (chunk !== list.lead.line && !BLOCK_VALUE.test(chunk) && !containsContactValue(chunk) && !containsIdentifier(chunk)
          // Rows that pass alone can be blocked once joined (a role phrase row and a name row), so the joined text gets the same block test as a window.
          && !insurerWindowBlocked(chunk, { scheduleRefs: true })) windows.push({ hit: { ...list.lead, line: chunk }, block: true, leadSize: new Set(contentTerms(list.lead.line)).size, conditional: list.conditional, addOn, ...waitBlock });
      }
    }
    list = null;
  };
  for (const hit of flow) {
    const line = hit.line;
    if (optional !== null && (hit.page !== optional || OPTIONAL_CLOSE(line))) optional = null;
    if (OPTIONAL_TITLE(line)) optional = hit.page;
    // I513-Q03 / E11-q06: inside an open list, a numbered row that continues the list's own numbering ("1." first, then the next number) is a row,
    // not a heading ("9. Cataracts,", "4. Unlimited Restore (Add on):" read like numbered headings and closed the list). A number out of sequence
    // ("3. 30-day waiting period" after "10.") is a heading again.
    const rowNumber = /^\s*(\d{1,2})\.(?!\d)\s/.exec(line);
    // WHY only a "List of" lead or an add-on list: on every list this rule moved the context of ~770 windows across 21 packs.
    const numberedList = list !== null && (list.listOf === true || list.addOn === true);
    // A sibling of a numbered lead-in ("1." after "23. ... Add on covers:") is not its row, so it keeps today's heading reading. A "List of" list starts
    // at 1; an add-on list may start anywhere ("7. Hospital Cash ..."), as its long rows always could.
    const nextNumber = list?.lastNumber !== undefined ? list.lastNumber + 1 : list?.listOf === true ? 1 : null;
    const numberedRow = numberedList && hit.page === list.lead.page && rowNumber !== null && labelKind(line) !== list.kind;
    const inSequence = numberedRow && (nextNumber === null || Number(rowNumber[1]) === nextNumber);
    // Only a row that cannot be a section title is kept from the heading reading: never an exclusion-code line, and in an add-on list only a title
    // row that ends with a colon ("4. Unlimited Restore (Add on):"), so a base section after the add-on rows ("3. Basic Covers") stays a heading.
    const listRow = inSequence && !HAS_EXCL_CODE.test(line) && (list.listOf === true || /:\s*$/.test(line));
    // What ends the list: in a "List of" list a number out of sequence ("5. Thirty day waiting period ..." after "2."); in an add-on list a number
    // that restarts ("1. In-patient Treatment" after "3."; a skip forward, "8." after "1.", stays a row as before); in both, an exclusion-code line
    // (the next standard exclusion, "3. 30-day waiting period - Code- Excl03 ...").
    const continues = list?.listOf === true ? inSequence : numberedRow && (list.lastNumber === undefined || Number(rowNumber[1]) > list.lastNumber);
    const outOfSequence = numberedRow && (!continues || HAS_EXCL_CODE.test(line));
    if (waitLead !== null && hit.page !== waitLead.page) waitLead = null;
    if (rowWait !== null && hit.page !== rowWait.page) rowWait = null;
    if (rowListWait !== null && hit.page !== rowListWait.page) rowListWait = null;
    if (isHeadingWindow(line) && !listRow) { flushBlock(); heading = { terms: contentTerms(line), addOn: ADD_ON.test(line) }; waitLead = null; rowWait = null; rowListWait = null; continue; }
    const short = !match(line);
    // R28-3: a wait sub-heading is never a row of the list above it; it closes that list and opens its own below.
    const waitHead = WAIT_SUBHEAD.test(line) && NOT_PED(line);
    if (waitHead) flushBlock();
    if (waitHead || HAS_EXCL_CODE.test(line)) rowWait = null;
    // A row of the open list: labelled (but not a sibling of a labelled lead-in, "b." after "a. ... table below"), short, or the first window after a
    // table lead-in (its header row). A row that is itself a lead-in starts a new list.
    const kind = labelKind(line);
    const sibling = kind !== null && list !== null && kind === list.kind;
    // E11-q06: a row printed as a short title line ending with a colon ("4. Unlimited Restore (Add on):") wraps its text to the next, unlabelled line
    // ("Provides unlimited restoration in a Policy Year."); that line is the row's own text, so the list stays open.
    const lastRow = list?.rows.at(-1);
    const wrapped = numberedList && lastRow !== undefined && kind === null && !match(lastRow.line) && labelKind(lastRow.line) !== null && /:\s*$/.test(lastRow.line) && !LEAD_IN.test(line.replace(/:\s*$/, ''));
    const isRow = list !== null && hit.page === list.lead.page && !sibling && !outOfSequence && (kind !== null || short || wrapped || (list.rows.length === 0 && /\btable\b/i.test(list.lead.line)));
    if (isRow && !(kind !== null && !short && LEAD_IN.test(line))) { list.rows.push(hit); if (rowNumber !== null) list.lastNumber = Number(rowNumber[1]); }
    else flushBlock();
    const inList = list !== null;
    const planNames = otherPlanNames(line, productWords);
    const conditional = (inList && list.conditional) || heading?.addOn === true || ADD_ON.test(line) || planNames.length > 0 || (optional !== null && OPTIONAL_DEICTIC.test(line));
    // addOn = a labelled row of an add-on list, with the same label kind as the list's first labelled row ("1.", "2." ...). WHY not the line's own
    // add-on word: a base-plan cover line that only names a rider is still the base plan. WHY not an add-on heading: a heading's scope runs to the
    // next numbered heading, so base-plan text after it would read as add-on text. WHY the same label kind: a "Notes:" row and an "a." line after
    // the add-on rows are not add-ons. Each of these would turn a Depends into a wrong No.
    const rowKind = inList && kind !== null ? (list.rowKind ??= kind) : null;
    const addOn = inList && list.addOn === true && rowKind !== null && rowKind === kind;
    // #623 review: an open wait lead-in covers only the rows that follow it. A new wait or duration lead and a list that is not a wait list close it for
    // the page and for a "List of" list opened later; a clause with the lead-in's own label ("b. ..." after "a. ...") closes the page-level one.
    if (rowWait !== null || rowListWait !== null) {
      const own = line === rowWait?.line || line === rowListWait?.line;
      // A row that prints its own duration ("ii. Cataract - 24 months waiting period") is a row, not a new lead: a line labelled with another
      // label kind than the lead-in's own item label ("ii." under "a. Expenses ...").
      const leadKind = itemLabelKind((rowWait ?? rowListWait).line);
      const childRow = kind !== null && leadKind !== null && kind !== leadKind;
      const newLead = !short && !own && !childRow && NEW_WAIT_LEAD.test(line) && !ACCIDENT_CARVE_OUT.test(line);
      const plainList = !inList && !short && LEAD_IN.test(line) && !listOfLead(line) && !ownWaitLead(line, short) && !listWaitLead(line) && !NAMES_LIST(line);
      if (newLead || plainList) { rowWait = null; rowListWait = null; }
      if (rowWait !== null && !own && kind !== null && kind === leadLabelKind(rowWait.line) && !NAMES_LIST(line)) rowWait = null;
    }
    // A clause that names the list ("f. List of specific disease/procedures") names the conditions of the wait lead-in still open for lists (after its
    // siblings "b. In case of enhancement ...", "c. ..."), so it reopens that lead for the rows printed after it on the page.
    if (NAMES_LIST(line) && rowListWait !== null) rowWait = rowListWait;
    if (!short) {
      const ctx = (seen.get(line) ?? 0) >= 3 ? new Set() : new Set([...(heading?.terms ?? []), ...(inList ? list.terms : [])]);
      const head = (seen.get(line) ?? 0) >= 3 || !heading ? null : new Set(heading.terms);
      // R29-2: a row under an open wait lead-in on its page (the list's own wait lead, the "List of" list's wait lead, else the page's open one).
      const rowLead = inList && list.waitOwn ? list.lead : (inList && list.rowWaitLead) || rowWait;
      // A line with the lead-in's own label kind is its sibling clause ("b. In case of enhancement ..." after "a. Expenses ..."; "ii. ..." after a lead
      // that prints "i. Expenses ..." inside it), not a row.
      const sibling = kind !== null && (kind === labelKind(rowLead?.line ?? '') || (kind === 1 && INLINE_ITEM.test(rowLead?.line ?? '')));
      const waitRow = rowLead !== null && rowLead.page === hit.page && rowLead.line !== line && !sibling && (inList || kind !== null || INLINE_ITEM.test(line))
        ? { waitRow: { lead: match(rowLead.line) ? { chunkId: rowLead.chunkId, page: rowLead.page, line: rowLead.line } : null } } : {};
      windows.push({ hit, terms: new Set(contentTerms(line)), ctx, head, conditional, addOn, ...(hit.carried ? { headTerms: new Set(contentTerms(hit.carried)) } : {}), ...waitRow });
    }
    const listOf = listOfLead(line);
    const waitOwn = !inList && ownWaitLead(line, short);
    if (!inList && (!short || listOf || waitOwn) && (LEAD_IN.test(line) || waitOwn)) list = { lead: hit, kind, rows: [], terms: contentTerms(line), conditional: ADD_ON.test(line) || conditional, addOn: ADD_ON_LIST.test(line), listOf: listOf || waitOwn, waitOwn, waitLead: listOf ? waitLead : null, rowWaitLead: listOf ? rowListWait : null };
    if (!short && listWaitLead(line)) waitLead = hit;
    if (!short && listWaitLead(line)) { rowWait = hit; rowListWait = hit; }
  }
  flushBlock();
  for (const window of windows) if (window.block) { window.terms = new Set(contentTerms(window.hit.line)); window.ctx = new Set(); }
  for (const window of windows) for (const term of [...window.terms]) for (const [pattern, alias] of WORDING_ALIASES) if (pattern.test(term)) window.terms.add(alias);
  for (const window of windows) if (window.head) for (const term of [...window.head]) for (const [pattern, alias] of WORDING_ALIASES) if (pattern.test(term)) window.head.add(alias);
  const df = new Map();
  let total = 0;
  for (const { terms } of windows) { total += terms.size; for (const term of terms) df.set(term, (df.get(term) ?? 0) + 1); }
  const conditionalLines = new Set(windows.filter(window => window.conditional).map(window => window.hit.line));
  const addOnLines = new Set(windows.filter(window => window.addOn).map(window => window.hit.line));
  // R28-1b: a page that prints two or more variants of one title ("ProHealth Select (A) ProHealth Select (B)", "Plan A ... Plan B") is a
  // per-variant table: a cap printed on it may not be the person's variant, so code never reads a Yes from it (limitCapYes).
  const variantPages = new Set();
  const labelsByPage = new Map();
  for (const { line, page } of all) {
    const byTitle = labelsByPage.get(page) ?? new Map();
    for (const m of String(line).matchAll(VARIANT_LABEL_G)) { const key = (m[1] ?? m[3]).toLowerCase(); byTitle.set(key, new Set([...(byTitle.get(key) ?? []), (m[2] ?? m[4]).toLowerCase()])); }
    labelsByPage.set(page, byTitle);
  }
  for (const [page, byTitle] of labelsByPage) if ([...byTitle.values()].some(labels => labels.size >= 2)) variantPages.add(page);
  const entry = { windows, df, N: windows.length, avg: windows.length > 0 && total > 0 ? total / windows.length : 1, conditionalLines, addOnLines, variantPages };
  if (rankCache.size >= RANK_CACHE_MAX) rankCache.delete(rankCache.keys().next().value);
  rankCache.set(key, entry);
  return entry;
}

// DG27: the first sentence window of a clause printed under a numbered heading whose title names the topic ("1.16. Nomination"), or null. Read by
// identity, never by best match: a window counts only inside that heading's clause (until the next heading, same page) and must itself name the topic,
// so a passing mention under another heading ("... his/her nominees ... valid discharge") never counts. A heading and its text in one window
// ("1.16. Nomination: The ...") is that clause too. The same block filters as every chat line apply (identity labels, contact values, identifiers):
// nothing here loosens them, so a clause whose every sentence is blocked gives null.
const HEADING_NUMBER = /^(?:\d+(?:\.\d+)*\.?|section\s+[a-z]\b\.?)\s+/i;
const INLINE_HEADING = /^\d+(?:\.\d+)*\.?\s+([^:.\n]{1,60}?)\s*[:\u2013-]\s+\S/u;
export function headedClauseIn(body, title) {
  if (!Array.isArray(body?.chunks) || !(title instanceof RegExp) || title.global || title.sticky) return null;
  const usable = line => line.length >= 20 && line.length <= LINE_MAX && !isNoisyWindow(line) && !containsContactValue(line) && !containsIdentifier(line) && title.test(line);
  let open = null;
  for (const hit of packWindows(body, () => true, 10000, 1)) {
    const { line } = hit;
    if (isHeadingWindow(line)) { open = title.test(line.replace(HEADING_NUMBER, '')) ? hit.page : null; continue; }
    const inline = INLINE_HEADING.exec(line);
    if (inline) {
      open = title.test(inline[1]) ? hit.page : null;
      if (open !== null && usable(line)) return { chunkId: hit.chunkId, page: hit.page, line };
      continue;
    }
    if (open !== null && hit.page !== open) open = null;
    if (open !== null && usable(line)) return { chunkId: hit.chunkId, page: hit.page, line };
  }
  return null;
}

/** Dedupe key for a quote line: case, whitespace, hyphen spacing ("Add-on", "Add- on") and punctuation are ignored, and so is the page. */
export const lineDedupeKey = line => String(line).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export function createInsurerWording({ fssHandoffs, referenceCache, holdingRepository }) {
  for (const [name, dependency] of Object.entries({ fssHandoffs, referenceCache, holdingRepository })) if (!dependency) throw new TypeError(`${name} is required.`);

  return Object.freeze({
    /** True when at least one of the holdings is linked to an FSS version whose pack is cached and readable now (the chat sync point waits on this). */
    async readyFor({ householdId, holdingIds }) {
      if (typeof householdId !== 'string' || !Array.isArray(holdingIds)) return false;
      for (const holdingId of holdingIds.slice(0, MAX_HOLDINGS)) {
        const link = await fssHandoffs.linkFor(holdingId);
        if (!link || link.householdId !== householdId || !link.versionId) continue;
        if (await readInsurerPack({ referenceCache, versionId: link.versionId })) return true;
      }
      return false;
    },
    /**
     * True when the holding's current FSS link (this household's) has a verified cached pack with at least one chunk and the holding document is
     * readable now: the same checks chat makes before it quotes the pack. Read by the holdings summary so the app never says "insurer terms
     * missing" for a holding chat can read. Fail closed: any gap or error is false, never a throw.
     */
    async packReadableFor({ householdId, holdingId }) {
      if (typeof householdId !== 'string' || typeof holdingId !== 'string') return false;
      try {
        const link = await fssHandoffs.linkFor(holdingId);
        if (!link || link.householdId !== householdId || !link.versionId) return false;
        const holding = await holdingRepository.getHolding({ householdId, holdingId });
        if (!holding?.documentId) return false;
        const readable = await holdingRepository.readableDocuments({ householdId, documentIds: [holding.documentId] });
        if (!readable.has(holding.documentId)) return false;
        const body = await readInsurerPack({ referenceCache, versionId: link.versionId });
        return Array.isArray(body?.chunks) && body.chunks.length >= 1;
      } catch {
        return false;
      }
    },
    /**
     * T3.8d: an unchecked insurer fact whose stored quote is cut off before its value gets the sentence of the same clause, read from the
     * linked pack, that holds the value. `holds(sentence)` decides. Same link, ownership and readability checks as linesFor; no model, nothing
     * stored. Returns { quote, page } or null (fail closed: a missing link, pack, clause or value is null, never a throw).
     */
    async quoteWithValue({ householdId, holdingId, quote, page, holds }) {
      if (typeof householdId !== 'string' || typeof holdingId !== 'string' || typeof quote !== 'string' || typeof holds !== 'function') return null;
      const link = await fssHandoffs.linkFor(holdingId);
      if (!link || link.householdId !== householdId || !link.versionId) return null;
      const holding = await holdingRepository.getHolding({ householdId, holdingId });
      if (!holding?.documentId) return null;
      const readable = await holdingRepository.readableDocuments({ householdId, documentIds: [holding.documentId] });
      if (!readable.has(holding.documentId)) return null;
      const body = await readInsurerPack({ referenceCache, versionId: link.versionId });
      if (!Array.isArray(body?.chunks)) return null;
      const squash = text => String(text ?? '').replace(/\s+/g, ' ').trim();
      const prefix = squash(quote).slice(0, 60);
      if (prefix.length < 20) return null;
      // WHY page first: the same clause heading can repeat in a pack; the stored page is the best hint, every page is the fallback.
      const ordered = [...body.chunks.filter(chunk => Number.isInteger(page) && chunk.pageNumber === page), ...body.chunks.filter(chunk => !(Number.isInteger(page) && chunk.pageNumber === page))];
      for (const chunk of ordered) {
        const text = squash(chunk.text);
        const at = text.indexOf(prefix);
        if (at < 0) continue;
        // The clause ends where the next numbered clause starts ("1.6. Post-..."), capped so a missing heading cannot pull in a page.
        const rest = text.slice(at, at + 800);
        const next = rest.slice(1).search(/\s\d+\.\d+\.\s+[A-Z]/);
        const windowText = next >= 0 ? rest.slice(0, next + 1) : rest;
        for (const sentence of windowText.split(/(?<=\.)\s+(?=[A-Z])/)) {
          if (!holds(sentence)) continue;
          let cut = sentence;
          if (cut.length > 160) {
            const token = cut.search(/\d/);
            const from = Math.max(0, Math.min(token - 60, cut.length - 160));
            cut = cut.slice(from, from + 160);
            // Cut at word boundaries, so the quote stays an exact substring of the pack text.
            if (from > 0) cut = cut.replace(/^\S*\s+/, '');
            if (from + 160 < sentence.length) cut = cut.replace(/\s+\S*$/, '');
          }
          return holds(cut) ? { quote: cut, page: chunk.pageNumber } : null;
        }
      }
      return null;
    },
    /**
     * DG27: { chunkId, versionId, holdingId, page, line } of the clause headed by `title` (headedClauseIn) in the first linked, readable pack that
     * prints one, or null. Same link, ownership and readability checks as linesFor; no model, nothing stored, never throws for a missing link or pack.
     */
    async headedClause({ householdId, holdingIds, title }) {
      if (typeof householdId !== 'string' || !Array.isArray(holdingIds) || !(title instanceof RegExp)) return null;
      for (const holdingId of holdingIds.slice(0, MAX_HOLDINGS)) {
        const link = await fssHandoffs.linkFor(holdingId);
        if (!link || link.householdId !== householdId || !link.versionId) continue;
        const holding = await holdingRepository.getHolding({ householdId, holdingId });
        if (!holding?.documentId) continue;
        const readable = await holdingRepository.readableDocuments({ householdId, documentIds: [holding.documentId] });
        if (!readable.has(holding.documentId)) continue;
        const body = await readInsurerPack({ referenceCache, versionId: link.versionId });
        const hit = body ? headedClauseIn(body, title) : null;
        if (hit) return { ...hit, versionId: link.versionId, holdingId };
      }
      return null;
    },
    /**
     * Map<holdingId, { productName: string | null, insurerName: string | null }>: the public catalogue plan name and insurer name of the cached
     * insurer pack each holding is linked to (#263). The insurer name is for matching a policy the user names by insurer in a question (#844).
     * Same checks as linesFor (link of this household, holding exists with a document, document still readable, pack verifies); a holding that fails
     * one is absent. Both names come from the pack's catalogue entry, never from the sealed or typed profile. No model, nothing stored, never throws for a missing link or pack.
     */
    async planNamesFor({ householdId, holdingIds }) {
      const names = new Map();
      if (typeof householdId !== 'string' || !Array.isArray(holdingIds)) return names;
      for (const holdingId of holdingIds.slice(0, PLAN_NAME_HOLDINGS)) {
        const link = await fssHandoffs.linkFor(holdingId);
        if (!link || link.householdId !== householdId || !link.versionId) continue;
        const holding = await holdingRepository.getHolding({ householdId, holdingId });
        if (!holding?.documentId) continue;
        const readable = await holdingRepository.readableDocuments({ householdId, documentIds: [holding.documentId] });
        if (!readable.has(holding.documentId)) continue;
        const body = await readInsurerPack({ referenceCache, versionId: link.versionId });
        if (!body) continue;
        names.set(holdingId, {
          productName: typeof body.product?.productName === 'string' ? body.product.productName : null,
          insurerName: typeof body.product?.insurerName === 'string' ? body.product.insurerName : null,
        });
      }
      return names;
    },
    /**
     * The subset of `terms` (contentTerms stems) that any linked, readable pack of these holdings prints (RW2-T3 typo check: a word the insurer prints is a
     * real word, never a typo). Same link, ownership and readability checks as linesFor; stores nothing; empty when nothing is linked.
     */
    async knowsTerms({ householdId, holdingIds, terms }) {
      const known = new Set();
      if (typeof householdId !== 'string' || !Array.isArray(holdingIds) || !Array.isArray(terms)) return known;
      for (const holdingId of holdingIds.slice(0, MAX_HOLDINGS)) {
        const link = await fssHandoffs.linkFor(holdingId);
        if (!link || link.householdId !== householdId || !link.versionId) continue;
        const holding = await holdingRepository.getHolding({ householdId, holdingId });
        if (!holding?.documentId) continue;
        const readable = await holdingRepository.readableDocuments({ householdId, documentIds: [holding.documentId] });
        if (!readable.has(holding.documentId)) continue;
        const body = await readInsurerPack({ referenceCache, versionId: link.versionId });
        if (!body) continue;
        const { df } = rankedPack(`${link.versionId}|${signatureFor(body)}`, body);
        for (const term of terms) if (df.has(term)) known.add(term);
      }
      return known;
    },
    /** [{ chunkId, versionId, holdingId, page, line }] for the question, at most `limit`, best effort. Never throws for a missing link, pack or line. */
    async linesFor({ householdId, holdingIds, question, limit = 2, mode = 'floor', topicQuestion = null, partFloor = false, askTerms = undefined }) {
      const found = [];
      const candidates = [];
      const ranked = mode === 'ranked';
      const queryTerms = ranked ? [...new Set(contentTerms(typeof question === 'string' ? question : ''))] : [];
      const ownTerms = ranked && typeof topicQuestion === 'string' ? [...new Set(contentTerms(topicQuestion))] : [];
      if (typeof householdId !== 'string' || !Array.isArray(holdingIds) || typeof question !== 'string' || !(limit > 0)) return found;
      for (const holdingId of holdingIds.slice(0, MAX_HOLDINGS)) {
        const link = await fssHandoffs.linkFor(holdingId);
        if (!link || link.householdId !== householdId || !link.versionId) continue;
        const holding = await holdingRepository.getHolding({ householdId, holdingId });
        if (!holding?.documentId) continue;
        const readable = await holdingRepository.readableDocuments({ householdId, documentIds: [holding.documentId] });
        if (!readable.has(holding.documentId)) continue;
        const body = await readInsurerPack({ referenceCache, versionId: link.versionId });
        if (!body) continue;
        if (ranked) {
          const pack = rankedPack(`${link.versionId}|${signatureFor(body)}`, body);
          // T9: a line joined to a heading-only exclusion line is ranked as the better of its own score and its heading's (it takes the heading's slot).
          const ownSet = new Set(ownTerms);
          const layWeight = term => (ownSet.size > 0 && !ownSet.has(term) ? LAY_TERM_WEIGHT : 1);
          const bm25 = terms => { let sum = 0; for (const term of queryTerms) if (terms.has(term)) { const df = pack.df.get(term) ?? 0; sum += layWeight(term) * Math.log(1 + (pack.N - df + 0.5) / (df + 0.5)); } return sum / (0.25 + 0.75 * terms.size / pack.avg); };
          const ctxScore = (terms, ctx) => { let sum = 0; for (const term of queryTerms) if (!terms.has(term) && ctx.has(term)) { const df = pack.df.get(term) ?? 0; sum += layWeight(term) * Math.log(1 + (pack.N - df + 0.5) / (df + 0.5)); } return sum / (0.25 + 0.75 * terms.size / pack.avg); };
          const bm25For = (terms, size) => { let sum = 0; for (const term of queryTerms) if (terms.has(term)) { const df = pack.df.get(term) ?? 0; sum += layWeight(term) * Math.log(1 + (pack.N - df + 0.5) / (df + 0.5)); } return sum / (0.25 + 0.75 * size / pack.avg); };
          const idf = term => { const df = pack.df.get(term) ?? 0; return Math.log(1 + (pack.N - df + 0.5) / (df + 0.5)); };
          const rarest = terms => terms.filter(term => pack.df.has(term)).sort((a, b) => idf(b) - idf(a) || a.localeCompare(b))[0];
          const topic = rarest(ownTerms) ?? rarest(queryTerms);
          const topicBoost = topic === undefined || queryTerms.length < 2 ? 0 : HEADING_TOPIC_WEIGHT * idf(topic);
          // R29-2: the row topic is the rarest own question word (no number, no frame or member word) that a wait-list row of this pack prints. Rows
          // that print it are marked waitRow, with their lead, so chat can keep one when other lines fill the budget (keepWaitRow).
          // #623 review: the row topic is the question's own topic word, never a fallback to another own word ("surgery" when "knee" is in no wait row).
          // It is the rarest own word (no number, no frame or member word); a word the pack never prints counts as rarest, so an unprinted topic
          // marks nothing. If no wait-list row prints it, no row is marked.
          const ownTopic = ownTerms.filter(term => !/\d/.test(term) && !ROW_SKIP.has(term)).sort((a, b) => idf(b) - idf(a) || a.localeCompare(b))[0];
          const rowTopic = ownTopic !== undefined && pack.windows.some(window => window.waitRow && window.terms.has(ownTopic)) ? ownTopic : undefined;
          const leadView = lead => ({ chunkId: lead.chunkId, versionId: link.versionId, holdingId, page: lead.page, line: lead.line, excluded: isExclusionText(lead.line), ...(pack.conditionalLines.has(lead.line) ? { conditional: true } : {}), ...(pack.addOnLines.has(lead.line) ? { addOn: true } : {}), ...(pack.variantPages.has(lead.page) ? { variantPage: true } : {}) });
          for (const { hit, terms, headTerms, ctx, head, conditional, addOn, block, leadSize, waitRow } of pack.windows) {
            // C: a conditional window stays a candidate and is sent; it is marked so chat labels it as another plan's or an add-on's text.
            // Rejected alternative: dropping it dropped the evidence of rows that need the add-on or Select text (g19, dg19, x091, x092, x096).
            // A block is scored with its lead-in's length, so its short rows (mostly numbers and labels) do not dilute the lead-in's terms.
            const own = block ? bm25For(terms, leadSize) : headTerms ? Math.max(bm25(terms), bm25(headTerms)) : bm25(terms);
            const score = own + (ctx ? CTX_WEIGHT * ctxScore(terms, ctx) : 0) + (head?.has(topic) && terms.has(topic) ? topicBoost : 0);
            const row = rowTopic !== undefined && waitRow !== undefined && terms.has(rowTopic) ? { waitRow: rowTopic, ...(waitRow.lead ? { lead: leadView(waitRow.lead) } : {}) } : {};
            if (score > 0) candidates.push({ hit, versionId: link.versionId, holdingId, order: candidates.length, score, conditional: conditional === true, addOn: addOn === true, variantPage: pack.variantPages.has(hit.page), ...row });
          }
          continue;
        }
        // A candidate is a sentence window (hard-wrapped PDF lines re-joined), never table, heading or template residue (G3).
        const match = line => line.length >= 20 && line.length <= LINE_MAX && !isNoisyWindow(line) && (partFloor ? clearsFocusFloor(question, line, askTerms) : clearsRelevanceFloor(question, line)) && !containsContactValue(line) && !containsIdentifier(line);
        const { conditionalLines, addOnLines, variantPages } = rankedPack(`${link.versionId}|${signatureFor(body)}`, body);
        for (const hit of packWindows(body, match, CANDIDATES_MAX)) candidates.push({ hit: { ...(conditionalLines.has(hit.line) ? { ...hit, conditional: true, ...(addOnLines.has(hit.line) ? { addOn: true } : {}) } : hit), ...(variantPages.has(hit.page) ? { variantPage: true } : {}) }, versionId: link.versionId, holdingId, order: candidates.length, rank: relevanceRank(question, hit.line) });
      }
      // Cross-pack dedupe keeps one copy of a sentence printed in several packs; every holding that prints it is remembered here, so the caller can
      // name all their plans on that one line (#263). Rejected: keeping a copy per holding, which spends the shared character budget twice.
      const holdersOf = new Map();
      for (const { hit, holdingId } of candidates) {
        const key = lineDedupeKey(hit.line);
        const holders = holdersOf.get(key) ?? [];
        if (!holders.includes(holdingId)) holders.push(holdingId);
        holdersOf.set(key, holders);
      }
      const alsoOf = (line, holdingId) => { const others = (holdersOf.get(lineDedupeKey(line)) ?? []).filter(id => id !== holdingId); return others.length > 0 ? { alsoHoldingIds: others } : {}; };
      if (ranked) {
        candidates.sort((a, b) => b.score - a.score || a.order - b.order);
        const seenRanked = new Set();
        for (const { hit, versionId, holdingId, score, conditional, addOn, variantPage, waitRow, lead } of candidates) {
          if (found.length >= limit) break;
          const key = lineDedupeKey(hit.line);
          if (seenRanked.has(key)) continue;
          seenRanked.add(key);
          found.push({ chunkId: hit.chunkId, versionId, holdingId, page: hit.page, line: hit.line, excluded: isExclusionText(hit.line), floor: clearsRelevanceFloor(question, hit.line), score, ...(conditional ? { conditional: true } : {}), ...(addOn ? { addOn: true } : {}), ...(variantPage ? { variantPage: true } : {}), ...alsoOf(hit.line, holdingId), ...(waitRow ? { waitRow } : {}), ...(lead ? { lead: { ...lead, ...alsoOf(lead.line, holdingId) } } : {}) });
        }
        return found;
      }
      // Ranked across every linked pack: the best lines win, not the first holding's or the first ones printed.
      candidates.sort((a, b) => b.rank.matched - a.rank.matched || a.rank.firstHit - b.rank.firstHit || a.order - b.order);
      const seen = new Set();
      const unique = candidates.filter(({ hit }) => { const key = lineDedupeKey(hit.line); if (seen.has(key)) return false; seen.add(key); return true; });
      const view = ({ hit, versionId, holdingId }) => ({ chunkId: hit.chunkId, versionId, holdingId, page: hit.page, line: hit.line, excluded: isExclusionText(hit.line), ...(hit.conditional ? { conditional: true } : {}), ...(hit.addOn ? { addOn: true } : {}), ...(hit.variantPage ? { variantPage: true } : {}), ...alsoOf(hit.line, holdingId) });
      for (const candidate of unique) { if (found.length >= limit) break; found.push(view(candidate)); }
      // G9: one benefit line and one exclusion line that carry the question's terms equally say opposite things. Both are kept (the best of each kind),
      // so the answer never silently picks one side; the caller words the conflict.
      if (found.length >= 2 && unique.length > found.length) {
        const kinds = new Set(found.map(item => item.excluded));
        if (kinds.size === 1) {
          const top = unique[0].rank.matched;
          const other = unique.find(candidate => isExclusionText(candidate.hit.line) !== found[0].excluded && candidate.rank.matched >= top);
          if (other) found[found.length - 1] = view(other);
        }
      }
      return found;
    },
  });
}
