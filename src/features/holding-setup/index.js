// Holding setup feature: the pure step machine behind the 4-5 button setup after a policy upload (chat-quality plan T2.1).
// The backend decides which step comes next and what the buttons are; the frontend only renders the step it is given.
// Pure code: no database, no clock (any time comes in through state), no provider. A step is done when its data exists, so the
// machine stores nothing and a person who comes back mid-setup resumes at the first unanswered step. All wording lives in
// src/contracts/holding-setup.js.
import {
  CONDITIONS, CONDITION_LABELS, HOLDING_SETUP_VERSION, NO_CONDITION_VALUE, OTHER_CONDITIONS_CHOICES, PEOPLE_ACTIONS, RELATION_LABELS,
  SETUP_INPUT_KINDS, SETUP_LEGAL_REVIEW, SETUP_RESULT_CODES, SETUP_STEPS, SETUP_WORDING, SUGGESTED_QUESTIONS,
  SUGGESTED_QUESTIONS_COUNT, conditionChips, otherConditionChips, relationButtons, validateTypedInput,
} from '../../contracts/holding-setup.js';
import { MEMBER_RELATIONSHIPS } from '../../contracts/member-relationships.js';

export { HOLDING_SETUP_VERSION, SETUP_STEPS };
export { DISPUTE_FACT_KEY, DISPUTE_SCOPE_KEY, disputedIdsOf, encodeDisputes } from './listed-disputes.js';
export { displayNameCase, waitDurationText } from './display-text.js';

const ADDED_PEOPLE_MAX = 10;

const membersOf = state => (Array.isArray(state?.members) ? state.members : []);
const declarationsOf = state => (Array.isArray(state?.declarations) ? state.declarations : []);
const confirmedMembers = state => membersOf(state).filter(member => member.state === 'confirmed');
// A row still waiting for the owner's decision is one the extractor read and nobody has confirmed or rejected.
const undecidedMembers = state => membersOf(state).filter(member => member.state !== 'confirmed' && member.state !== 'not_on_policy');

const conditionLabelOf = declaration => declaration.conditionLabel || CONDITION_LABELS[declaration.conditionId] || declaration.conditionId;
const relationLabelOf = relation => RELATION_LABELS[relation] || RELATION_LABELS.other;

function peopleStepDone(state) {
  return undecidedMembers(state).length === 0 && confirmedMembers(state).length > 0;
}

function membersNeedingConditions(state) {
  return confirmedMembers(state).filter(member => !member.conditionsAnsweredAt);
}

// Members whose "anything you did not tell the insurer" question is still open (step 5, only when the step is switched on).
function membersNeedingInsurerCheck(state) {
  return confirmedMembers(state).filter(member => !member.insurerCheckAnsweredAt);
}

const listedOf = (state, member) => declarationsOf(state).filter(declaration => declaration.memberId === member.memberId && declaration.listed === true);
// The chip key of a listed condition: the service sets it per printed item (`other:<words>` for an unknown one); a state without keys falls back to the id.
const keyOfListed = declaration => declaration.key ?? declaration.conditionId;
// What the person already declared themselves (not the schedule's listing): shown read-only when the step is reopened.
const toldOf = (state, member) => declarationsOf(state).filter(declaration => declaration.memberId === member.memberId && declaration.listed !== true);

/** The first unanswered step. Same state in, same step out; steps cannot be skipped because each one tests its own data in order. */
export function nextStep(state) {
  if (!state?.profileConfirmed) return 'confirm_policy';
  if (!peopleStepDone(state)) return 'confirm_people';
  if (membersNeedingConditions(state).length > 0) return 'declared_conditions';
  if (state.otherConditionsEnabled === true && membersNeedingInsurerCheck(state).length > 0) return 'other_conditions';
  return 'ready';
}

/**
 * Integer that grows with every recorded fact (policy confirmed, member decided, conditions answered, insurer check answered,
 * declaration written). Every accepted answer records at least one fact, so a stale ifMatch can never equal the current revision.
 */
export function setupRevision(state) {
  const decidedMembers = membersOf(state).filter(member => member.state === 'confirmed' || member.state === 'not_on_policy').length;
  const conditionAnswers = membersOf(state).filter(member => member.conditionsAnsweredAt).length;
  const insurerAnswers = membersOf(state).filter(member => member.insurerCheckAnsweredAt).length;
  // A reopened conditions step clears an answer (-1 above) and raises the row revision (+1 or more), so the sum never falls back to an
  // earlier value. The row revision only grows, which is why it is added whole.
  const rowRevisions = membersOf(state).reduce((sum, member) => sum + (Number.isInteger(member.revision) ? member.revision : 0), 0);
  return (state?.profileConfirmed ? 1 : 0) + decidedMembers + conditionAnswers + insurerAnswers + declarationsOf(state).length + rowRevisions;
}

function declaredConditionText(state, member) {
  // A listed condition the person disputes is never printed as a plain condition: it would read as "has it".
  const labels = declarationsOf(state).filter(declaration => declaration.memberId === member.memberId)
    .map(declaration => `${conditionLabelOf(declaration)}${declaration.listed === true && declaration.disputedListed === true ? SETUP_WORDING.ready.listedDisputedSuffix : ''}`);
  return labels.length > 0 ? labels.join(', ') : SETUP_WORDING.ready.noConditions;
}

function suggestedQuestionsFor(state) {
  const anyDeclared = declarationsOf(state).length > 0;
  // With a declared condition the waiting-period questions lead; otherwise the general cover questions do.
  const ordered = anyDeclared ? SUGGESTED_QUESTIONS : [...SUGGESTED_QUESTIONS.slice(2), ...SUGGESTED_QUESTIONS.slice(0, 2)];
  return ordered.slice(0, SUGGESTED_QUESTIONS_COUNT);
}

function peopleView(state) {
  const rows = undecidedMembers(state);
  const wording = SETUP_WORDING.confirm_people;
  const noPeople = confirmedMembers(state).length === 0 && rows.length === 0;
  return {
    prompt: noPeople ? wording.promptNoPeople : wording.prompt,
    why: wording.why,
    items: rows.map(member => {
      // A printed relation is relative to the proposer, so it only preselects a button; the person still answers (roadmap risk E).
      const suggestedRelation = MEMBER_RELATIONSHIPS.includes(member.relationPrinted) ? member.relationPrinted : null;
      return {
        rowId: member.rowId,
        displayName: member.displayName,
        question: wording.relationQuestion(member.displayName),
        actions: [
          { kind: 'confirm', value: 'confirm', label: wording.confirmLabel },
          { kind: 'confirm', value: 'not_on_policy', label: wording.notOnPolicyLabel },
        ],
        relationKind: 'choose_one',
        relationButtons: relationButtons(),
        edgeOptions: [{ value: 'fix_name', label: wording.fixNameLabel, typedInput: 'member_name_fix' }],
        page: Number.isInteger(member.page) ? member.page : null,
        suggestedRelation,
        ageBand: member.ageBand ?? null,
        selfQuestion: suggestedRelation === 'self' ? wording.selfQuestion(member.displayName) : null,
      };
    }),
    edgeOptions: [{ value: 'add_person', label: wording.addPersonLabel, typedInput: 'member_name_fix', relationButtons: relationButtons() }],
  };
}

function declaredView(state) {
  const wording = SETUP_WORDING.declared_conditions;
  return {
    prompt: null,
    why: wording.why,
    items: membersNeedingConditions(state).map(member => {
      const listed = listedOf(state, member);
      const told = toldOf(state, member);
      const toldIds = new Set(told.map(declaration => declaration.conditionId).filter(id => id !== 'other'));
      const details = Array.isArray(member.listedDetails) ? member.listedDetails : [];
      return {
        rowId: member.rowId,
        memberId: member.memberId,
        displayName: member.displayName,
        relationToOwner: member.relationToOwner,
        question: listed.length > 0 ? wording.prompt(member.displayName) : wording.promptNothingListed(member.displayName),
        kind: 'choose_many',
        listed: listed.map(declaration => ({
          conditionId: declaration.conditionId, key: keyOfListed(declaration), label: conditionLabelOf(declaration), kept: declaration.disputedListed !== true,
          page: Number.isInteger(member.page) ? member.page : null,
        })),
        // Extra detail printed in the schedule's annexure (an ICD code and its description); it never becomes a chip of its own.
        ...(details.length > 0 ? { listedDetail: details.map(({ code, text }) => ({ code, text })) } : {}),
        // Conditions the person already declared are read-only here (edit or delete them in the declarations list) and are not offered as chips again.
        ...(told.length > 0 ? { alreadyTold: told.map(declaration => ({ conditionId: declaration.conditionId, label: conditionLabelOf(declaration) })), alreadyToldLabel: wording.alreadyToldLabel } : {}),
        buttons: conditionChips().filter(chip => !toldIds.has(chip.value)),
        edgeOptions: [{ value: 'other', label: wording.otherLabel, typedInput: 'other_condition_label' }, { value: 'not_sure', label: wording.notSureLabel }],
      };
    }),
  };
}

function otherView(state) {
  const wording = SETUP_WORDING.other_conditions;
  return {
    prompt: wording.prompt,
    why: wording.why,
    items: membersNeedingInsurerCheck(state).map(member => ({
      rowId: member.rowId,
      memberId: member.memberId,
      displayName: member.displayName,
      relationToOwner: member.relationToOwner,
      kind: 'choose_many',
      buttons: otherConditionChips(),
      edgeOptions: [{ value: 'other', label: wording.otherLabel, typedInput: 'other_condition_label' }],
    })),
    buttons: [{ kind: 'confirm', value: 'save', label: wording.saveLabel }, { kind: 'confirm', value: 'skip', label: wording.skipLabel }],
  };
}

function readyView(state) {
  const wording = SETUP_WORDING.ready;
  return {
    prompt: wording.prompt,
    why: wording.why,
    summary: {
      lines: confirmedMembers(state).map(member => wording.line(relationLabelOf(member.relationToOwner), member.displayName, declaredConditionText(state, member))),
      suggestedQuestions: suggestedQuestionsFor(state),
    },
  };
}

/** What the frontend renders for the current step. The same state always gives the same view. */
export function describeStep(state) {
  const step = nextStep(state);
  const base = { version: HOLDING_SETUP_VERSION, step, revision: setupRevision(state), legalReview: SETUP_LEGAL_REVIEW };
  if (step === 'confirm_policy') {
    const wording = SETUP_WORDING.confirm_policy;
    return { ...base, prompt: wording.prompt, why: wording.why, items: [], buttons: [{ kind: 'confirm', value: 'confirm', label: wording.confirmLabel }], edgeOptions: [{ value: 'something_else', label: wording.somethingElseLabel }] };
  }
  if (step === 'confirm_people') return { ...base, ...peopleView(state) };
  if (step === 'declared_conditions') {
    const view = declaredView(state);
    return { ...base, ...view, prompt: view.items[0].question };
  }
  if (step === 'other_conditions') return { ...base, ...otherView(state) };
  return { ...base, ...readyView(state) };
}

const reject = (code, reason) => ({ ok: false, code, reason });
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasOnlyKeys = (value, keys) => isPlainObject(value) && Object.keys(value).every(key => keys.includes(key));

// Every offered row must be answered exactly once; a repeated or unknown row id means the client is not rendering this step.
function coversExactly(offered, answered, keyOf) {
  if (!Array.isArray(answered) || answered.length !== offered.length) return false;
  const answeredKeys = new Set(answered.map(keyOf));
  return answeredKeys.size === offered.length && offered.every(key => answeredKeys.has(key));
}

function normalisePeople(state, answers) {
  if (!hasOnlyKeys(answers, ['members', 'added'])) return reject(SETUP_RESULT_CODES.answerInvalid, 'unknown_field');
  const rows = undecidedMembers(state);
  const answeredRows = answers.members ?? [];
  if (!coversExactly(rows.map(row => row.rowId), answeredRows, answer => answer?.rowId)) return reject(SETUP_RESULT_CODES.answerInvalid, 'rows_mismatch');
  let typed = false;
  const members = [];
  for (const answer of answeredRows) {
    if (!hasOnlyKeys(answer, ['rowId', 'action', 'relationToOwner', 'nameFix']) || !PEOPLE_ACTIONS.includes(answer.action)) return reject(SETUP_RESULT_CODES.answerInvalid, 'action_invalid');
    const entry = { rowId: answer.rowId, action: answer.action };
    if (answer.action === 'confirm') {
      if (!MEMBER_RELATIONSHIPS.includes(answer.relationToOwner)) return reject(SETUP_RESULT_CODES.answerInvalid, 'relation_invalid');
      entry.relationToOwner = answer.relationToOwner;
    } else if (answer.relationToOwner !== undefined) {
      return reject(SETUP_RESULT_CODES.answerInvalid, 'relation_not_allowed');
    }
    if (answer.nameFix !== undefined) {
      const fixed = validateTypedInput('member_name_fix', answer.nameFix);
      if (!fixed.ok) return reject(SETUP_RESULT_CODES.answerInvalid, 'name_fix_length');
      entry.nameFix = fixed.text;
      typed = true;
    }
    members.push(entry);
  }
  const addedAnswers = answers.added ?? [];
  if (!Array.isArray(addedAnswers) || addedAnswers.length > ADDED_PEOPLE_MAX) return reject(SETUP_RESULT_CODES.answerInvalid, 'added_invalid');
  const added = [];
  for (const person of addedAnswers) {
    const name = validateTypedInput('member_name_fix', person?.name);
    if (!hasOnlyKeys(person, ['name', 'relationToOwner']) || !name.ok || !MEMBER_RELATIONSHIPS.includes(person.relationToOwner)) return reject(SETUP_RESULT_CODES.answerInvalid, 'added_invalid');
    added.push({ name: name.text, relationToOwner: person.relationToOwner });
    typed = true;
  }
  // One person is the owner: a second "Me" (against a confirmed self row or inside this answer) is refused, not silently made a dependent.
  const selfCount = confirmedMembers(state).filter(member => member.relationToOwner === 'self').length
    + members.filter(entry => entry.action === 'confirm' && entry.relationToOwner === 'self').length
    + added.filter(person => person.relationToOwner === 'self').length;
  if (selfCount > 1) return reject(SETUP_RESULT_CODES.answerInvalid, 'second_self');
  // The step is never done with nobody covered.
  const confirmedAfter = confirmedMembers(state).length + members.filter(entry => entry.action === 'confirm').length + added.length;
  if (confirmedAfter === 0) return reject(SETUP_RESULT_CODES.answerInvalid, 'nobody_confirmed');
  return { ok: true, normalised: { members, added }, typed };
}

const isUniqueList = list => Array.isArray(list) && new Set(list).size === list.length;

// An 'other' chip is the only chip that carries typed text: the label is required with it and refused without it.
function otherLabelOf(answer, hasOther) {
  if (hasOther) {
    const label = validateTypedInput('other_condition_label', answer.otherLabel);
    return label.ok ? { ok: true, label: label.text } : { ok: false };
  }
  return answer.otherLabel === undefined ? { ok: true, label: null } : { ok: false };
}

function normaliseDeclared(state, answers) {
  if (!hasOnlyKeys(answers, ['members'])) return reject(SETUP_RESULT_CODES.answerInvalid, 'unknown_field');
  const offered = membersNeedingConditions(state);
  if (!coversExactly(offered.map(row => row.rowId), answers.members, answer => answer?.rowId)) return reject(SETUP_RESULT_CODES.answerInvalid, 'rows_mismatch');
  let typed = false;
  const members = [];
  for (const answer of answers.members) {
    if (!hasOnlyKeys(answer, ['rowId', 'keptListed', 'added', 'otherLabel', 'notSure'])) return reject(SETUP_RESULT_CODES.answerInvalid, 'conditions_invalid');
    const member = offered.find(row => row.rowId === answer.rowId);
    const listedIds = new Set(listedOf(state, member).map(declaration => declaration.conditionId));
    const listedKeys = new Set(listedOf(state, member).map(keyOfListed));
    // keptListed is required, never defaulted: leaving it out would read as "every listed condition was unticked" and write a dispute.
    // It names listed chips by key, so one unknown condition can be kept while another is unticked.
    if (!isUniqueList(answer.keptListed) || !answer.keptListed.every(key => listedKeys.has(key))) return reject(SETUP_RESULT_CODES.answerInvalid, 'kept_listed_invalid');
    // A row with at least one kept listed chip is answered on its own: an empty `added` then means "nothing else". A row with no kept
    // listed chip still needs one tap (a condition or "None"), so an untouched row is never saved as an answer.
    if (!isUniqueList(answer.added) || (answer.added.length === 0 && answer.keptListed.length === 0) || !answer.added.every(value => value === NO_CONDITION_VALUE || CONDITIONS.includes(value))) return reject(SETUP_RESULT_CODES.answerInvalid, 'conditions_invalid');
    // "None" excludes every other chip: a person cannot have no further conditions and one at the same time.
    if (answer.added.includes(NO_CONDITION_VALUE) && answer.added.length > 1) return reject(SETUP_RESULT_CODES.answerInvalid, 'none_not_alone');
    // A condition the schedule lists is answered by keeping or unticking its listed chip, never by adding it again. "Other" is exempt:
    // a printed condition outside the button list is stored as `other`, and a typed Other names a different condition.
    if (answer.added.some(id => id !== 'other' && listedIds.has(id))) return reject(SETUP_RESULT_CODES.answerInvalid, 'added_is_listed');
    if (answer.notSure !== undefined && typeof answer.notSure !== 'boolean') return reject(SETUP_RESULT_CODES.answerInvalid, 'not_sure_invalid');
    if (answer.notSure === true && answer.added.includes(NO_CONDITION_VALUE)) return reject(SETUP_RESULT_CODES.answerInvalid, 'not_sure_with_none');
    const other = otherLabelOf(answer, answer.added.includes('other'));
    if (!other.ok) return reject(SETUP_RESULT_CODES.answerInvalid, 'other_label_length');
    const entry = { rowId: answer.rowId, keptListed: [...answer.keptListed], added: [...answer.added], notSure: answer.notSure === true };
    if (other.label !== null) { entry.otherLabel = other.label; typed = true; }
    members.push(entry);
  }
  return { ok: true, normalised: { members }, typed };
}

function normaliseOther(state, answers) {
  if (!isPlainObject(answers) || !OTHER_CONDITIONS_CHOICES.includes(answers.choice)) return reject(SETUP_RESULT_CODES.answerInvalid, 'choice_invalid');
  if (answers.choice === 'skip') return hasOnlyKeys(answers, ['choice']) ? { ok: true, normalised: { choice: 'skip', members: [] }, typed: false } : reject(SETUP_RESULT_CODES.answerInvalid, 'unknown_field');
  if (!hasOnlyKeys(answers, ['choice', 'members'])) return reject(SETUP_RESULT_CODES.answerInvalid, 'unknown_field');
  const offered = membersNeedingInsurerCheck(state);
  if (!coversExactly(offered.map(row => row.rowId), answers.members, answer => answer?.rowId)) return reject(SETUP_RESULT_CODES.answerInvalid, 'rows_mismatch');
  let typed = false;
  const members = [];
  for (const answer of answers.members) {
    // An empty list is a valid save: "nothing else" for that person.
    if (!hasOnlyKeys(answer, ['rowId', 'conditions', 'otherLabel']) || !isUniqueList(answer.conditions) || !answer.conditions.every(value => CONDITIONS.includes(value))) return reject(SETUP_RESULT_CODES.answerInvalid, 'conditions_invalid');
    const other = otherLabelOf(answer, answer.conditions.includes('other'));
    if (!other.ok) return reject(SETUP_RESULT_CODES.answerInvalid, 'other_label_length');
    const entry = { rowId: answer.rowId, conditions: [...answer.conditions] };
    if (other.label !== null) { entry.otherLabel = other.label; typed = true; }
    members.push(entry);
  }
  return { ok: true, normalised: { choice: 'save', members }, typed };
}

function normalisePolicy(answers) {
  if (!hasOnlyKeys(answers, ['choice', 'candidateId'])) return reject(SETUP_RESULT_CODES.answerInvalid, 'choice_invalid');
  // The edge option value is 'something_else'; it means the same as 'not_listed' and is stored under that one name.
  const notListed = answers.choice === 'not_listed' || answers.choice === 'something_else';
  if (answers.choice !== 'confirm' && !notListed) return reject(SETUP_RESULT_CODES.answerInvalid, 'choice_invalid');
  // The candidate id is the one the screen showed. A missing or different one is not a bad answer shape but a stale screen, so the
  // service (which knows the current best candidate) refuses it with a conflict; the machine only checks the shape.
  const { candidateId } = answers;
  if (notListed) {
    if (candidateId !== undefined) return reject(SETUP_RESULT_CODES.answerInvalid, 'candidate_invalid');
    return { ok: true, normalised: { choice: 'not_listed' }, typed: false };
  }
  if (candidateId !== undefined && (typeof candidateId !== 'string' || candidateId === '' || candidateId.length > 200)) return reject(SETUP_RESULT_CODES.answerInvalid, 'candidate_invalid');
  return { ok: true, normalised: { choice: 'confirm', ...(candidateId === undefined ? {} : { candidateId }) }, typed: false };
}

/**
 * Checks one submitted answer against the current state. Returns { ok: true, step, revision, answers } with the answers
 * normalised, or { ok: false, code, reason } with a SETUP_RESULT_CODES code. Order matters: a stale ifMatch is reported before
 * anything else so the client refetches the step instead of fixing an answer to a screen that no longer exists.
 */
export function checkSetupAnswer(state, submission) {
  const { step, answers, inputKind, ifMatch } = submission ?? {};
  if (!Number.isInteger(ifMatch)) return reject(SETUP_RESULT_CODES.answerInvalid, 'if_match_missing');
  const revision = setupRevision(state);
  if (ifMatch !== revision) return reject(SETUP_RESULT_CODES.revisionConflict, 'stale_revision');
  if (!SETUP_STEPS.includes(step) || step !== nextStep(state) || step === 'ready') return reject(SETUP_RESULT_CODES.stepInvalid, 'not_current_step');
  if (!SETUP_INPUT_KINDS.includes(inputKind)) return reject(SETUP_RESULT_CODES.answerInvalid, 'input_kind_invalid');
  const normalisers = {
    confirm_policy: () => normalisePolicy(answers),
    confirm_people: () => normalisePeople(state, answers),
    declared_conditions: () => normaliseDeclared(state, answers),
    other_conditions: () => normaliseOther(state, answers),
  };
  const result = normalisers[step]();
  if (!result.ok) return result;
  // Typed text is legal only in the two typed inputs, and only when the person chose to type (inputKind 'typed').
  if (result.typed !== (inputKind === 'typed')) return reject(SETUP_RESULT_CODES.answerInvalid, 'input_kind_mismatch');
  return { ok: true, step, revision, answers: result.normalised };
}
