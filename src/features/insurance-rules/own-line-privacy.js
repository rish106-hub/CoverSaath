// #844: may one line of the person's own document be quoted in a chat reply? Pure: no I/O. Fail-safe: a line that is not clearly general policy
// wording is held back, and the reply names only its page. Identity labels and long numbers are the caller's own rules (`withheldBy`), not repeated here.
import { containsIdentifier } from '../chat-answer-guard/index.js';
import { stripIdentifiers } from './identifier-strip.js';

export const OWN_LINE_QUOTE_MAX = 160;
const TEXT_MAX = 1200;

// Words about one person's health. A general exclusion that names a condition is held back too: code cannot tell it from a remark about the person.
const HEALTH = /\b(?:diagnos|suffer|ailment|treated\s+for|treatment\s+of\s+(?:his|her|their)|history\s+of|known\s+case|declared|disclosed|loading|icd|diabet|hypertens|cancer|carcinom|tumou?r|asthma|hiv|aids\b|tubercul|depress|anxi|schizo|bipolar|epilep|thyroid|cardiac|heart|kidney|renal|hepat|arthrit|stroke|hernia|catarac|obes|alcohol)/iu;
const PERSON = /\b(?:mr|mrs|ms|miss|master|shri|smt|kumari|dr|baby\s+of|s\/o|d\/o|w\/o)\b/iu;

// The capitalised words of general policy wording. WHY an allow-list: a name nobody told us about looks like any other capitalised word.
const GENERAL = new Set(`a accommodation actual actuals additional admission all allowance ambulance amount an and any applicable are as at base before benefit benefits by
care cashless charges childbirth claim claims clause code company condition conditions cost cover coverage covered covers daily day days deductible delivery described details does
each emergency excess exclusion exclusions excluded expenses expense excl facility family floater following for from general he health hospital hospitalisation hospitalised hospitalization icu if illness
in included including inpatient inr insurance insured insurer intensive is it item its lakh limit limited limits line list maternity maximum may medical mental month months network new newborn nil no non none normal not note of on
only opted option optional or other our out outpatient package part pay payable paid per percent person plan policy post pre pregnancy private procedure procedures psychiatric reimbursement related
rent restoration restore restored rider road room rs rupees schedule section see semi service services shall shared single special specific standard sub subject such sum surgery surgical table terms that the there these they this
to towards transport treatment treatments twin two under unit up upto value waiting waived ward we when where which will with within without year years yes you your`.split(/\s+/u));

const words = text => text.match(/\p{L}[\p{L}\p{M}]*/gu) ?? [];
const foldName = value => String(value ?? '').normalize('NFKC').toLowerCase();

/** True when the line may be quoted. `names`: the household's own member names. `withheldBy(text)`: the caller's identity-label and number rules. */
export function ownLineQuotable(line, { names = [], withheldBy = null } = {}) {
  const text = String(line ?? '').normalize('NFKC');
  if (text === '' || text.length > TEXT_MAX || typeof withheldBy !== 'function' || withheldBy(text)) return false;
  if (containsIdentifier(text) || stripIdentifiers(text).removed.length > 0 || HEALTH.test(text) || PERSON.test(text)) return false;
  const all = words(text);
  // Names cannot be told apart in a script without capital letters.
  if (all.some(word => !/^[a-z]+$/iu.test(word))) return false;
  const lower = new Set(all.map(word => word.toLowerCase()));
  if (names.some(name => words(foldName(name)).some(part => part.length > 1 && !GENERAL.has(part) && lower.has(part)))) return false;
  const capitals = all.filter(word => word.length > 1 && /^\p{Lu}/u.test(word));
  return capitals.every(word => GENERAL.has(word.toLowerCase()));
}
