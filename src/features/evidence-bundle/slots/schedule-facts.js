// The schedule_facts slot: the asked policy facts of each holding, each cited to a printed line. Insurer process facts have their own slot.
import { BUNDLE_PROCESS_FACT_KEYS } from '../../../contracts/evidence-bundle.js';
import { factEntries, gapOf } from '../item.js';

const SLOT = 'schedule_facts';

export function scheduleFactsSlot({ ask, holdings }) {
  const keys = ask.factKeys.filter(key => !BUNDLE_PROCESS_FACT_KEYS.includes(key));
  if (keys.length === 0) return { items: [], gaps: [gapOf(SLOT, null, null, 'not_on_topic')] };
  return factEntries(SLOT, keys, ask, holdings);
}
