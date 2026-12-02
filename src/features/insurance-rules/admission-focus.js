// #393 F3: a coverage or payment question about a hospital stay for an illness the plan's wording never names ("hospitalised for dengue, how much
// will I pay?", "foot ulcer ka admission covered hai?"). Pure, no I/O.
import { treatmentWordsIn } from './chat-intent.js';
import { chronicConditionIdsIn } from './ped-unknown.js';

export const INPATIENT_QUERY = 'in-patient treatment hospitalisation';
export const INPATIENT_LINE = /\bin-?\s?patient\b/i;
export const ADMISSION_LEAD = 'The illness you named is not listed by name in your plan\'s wording. A hospital stay for an illness comes under in-patient treatment, subject to the policy\'s waiting periods and exclusions.'; // FOR LEGAL REVIEW
const ADMISSION_ASK = /\b(?:admit(?:ted)?|admission|hospitali[sz](?:ed|ation)|in-?patient|bharti|bhartee)\b/i;
const PAY_ASK = /\b(?:claims?|covered|cover|paid|pay|approved|reimburse\w*|milega|milegi|kitna|pocket|bill)\b/i;
const GENERIC = /^(?:surgery|operation|procedure|admit(?:ted)?|admission|hospitali[sz](?:e|ed|ation)|room|accident|maternity|pregnan(?:t|cy)|fracture)$/;

export const isAdmissionCoverageAsk = text => ADMISSION_ASK.test(String(text ?? '')) && PAY_ASK.test(String(text ?? ''));
/** The illness words of the question that a wording lookup must miss before the in-patient answer applies (generic and chronic words set aside). */
export function admissionIllnessWords(text) {
  const chronic = new Set(chronicConditionIdsIn(text));
  return treatmentWordsIn(text).filter(word => !GENERIC.test(word) && !chronic.has(word) && !/^(?:diabet\w*|bp|blood pressure|hypertension|thyroid|asthma|heart)$/.test(word));
}
