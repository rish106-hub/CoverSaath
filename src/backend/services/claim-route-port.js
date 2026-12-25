// Chat claim-route port (#501/#503 R19): the `claimRouteInputs` port of chat-v1-service.js. It feeds the owner's stored claim answers (cover kind,
// SI left, bonus rule, cash comfort, priority, group exit, and the one stored cashless hospital) into the chat card's own input adapter
// (buildClaimRouteScenario), which still reads the event from the question and lists what is missing. It exists so the card uses what the user
// already answered instead of asking again. Read only; no model call. The route itself is decided by the engine (routeClaim), never here.

import { buildClaimRouteScenario } from '../../features/insurance-rules/claim-route-inputs.js';

/**
 * @param {{ claimInputs: { chatAnswersFor: Function }, holdingMemberRepository: object, getDeclarations: () => object, clock?: () => Date }} deps
 * @returns {{ load: Function }} load returns buildClaimRouteScenario's result, plus `hospital` (the stored hospital name) on a scenario that used it.
 */
export function createClaimRoutePort({ claimInputs, holdingMemberRepository, getDeclarations, clock = () => new Date() }) {
  async function load({ householdId, adultId, message, resolved, members, context }) {
    const today = clock().toISOString().slice(0, 10);
    // A failed read (decrypt, database, or the owner check for a viewer) must not drop the turn to the paid model path: it falls back to
    // no stored answers, which is the card's built-in behaviour (it then asks for what is missing).
    let stored = { covers: {}, household: {}, hospitalName: null, unread: true };
    try {
      stored = await claimInputs.chatAnswersFor({ householdId, principal: { adultId }, asOf: today });
    } catch {
      // fall back to no stored answers
    }
    const memberRows = [];
    for (const holdingId of context.holdingIds) for (const row of (await holdingMemberRepository.list({ householdId, adultId, holdingId })).members) memberRows.push(row);
    const { declarations } = await getDeclarations().list({ householdId, adultId });
    const loaded = buildClaimRouteScenario({
      holdingIds: context.holdingIds, facts: context.facts, places: context.places, conflicts: context.conflicts, memberRows, declarations, members, resolved,
      message, answers: stored.unread ? {} : { covers: stored.covers, household: stored.household }, scopedSubLimits: stored.scopedSubLimits ?? [], scopedWaits: stored.scopedWaits ?? [], waitsUnread: stored.unread === true, today,
    });
    return loaded.kind === 'scenario' && stored.hospitalName ? { ...loaded, hospital: stored.hospitalName } : loaded;
  }
  return Object.freeze({ load });
}
