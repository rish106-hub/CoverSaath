// Holding setup feature: the pure step machine behind the 4-5 button setup after a policy upload (chat-quality plan T2.1).
// The backend decides which step comes next and what the buttons are; the frontend only renders the step it is given.
// Pure code: no database, no clock (any time comes in through state), no provider. A step is done when its data exists, so the
// machine stores nothing and a person who comes back mid-setup resumes at the first unanswered step. All wording lives in
// src/contracts/holding-setup.js.
import {
  CHECK_ANSWERS, CONDITIONS, CONDITION_LABELS, HOLDING_SETUP_VERSION, NO_CONDITION_VALUE, PEOPLE_ACTIONS, RELATION_LABELS,
  SETUP_INPUT_KINDS, SETUP_LEGAL_REVIEW, SETUP_RESULT_CODES, SETUP_STEPS, SETUP_WORDING, SUGGESTED_QUESTIONS,
  SUGGESTED_QUESTIONS_COUNT, conditionChips, relationButtons, validateTypedInput, yesNoUnsureButtons,
} from '../../contracts/holding-setup.js';
import { MEMBER_RELATIONSHIPS } from '../../contracts/member-relationships.js';

export { HOLDING_SETUP_VERSION, SETUP_STEPS };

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

// Declared conditions the schedule does not list, for a member whose insurer check is still open. Listed conditions are never asked:
// the policy document already states them, so asking would turn a document reading into the person's statement.
export function pendingInsurerChecks(state) {
  const pending = [];
  for (const member of confirmedMembers(state)) {
    if (member.insurerCheckAnsweredAt) continue;
    for (const declaration of declarationsOf(state)) {
      if (declaration.memberId === member.memberId && declaration.listed === false) {
        pending.push({ rowId: member.rowId, memberId: member.memberId, displayName: member.displayName, declaration });
      }
    }
  }
  return pending;
}

/** The first unanswered step. Same state in, same step out; steps cannot be skipped because each one tests its own data in order. */
export function nextStep(state) {
  if (!state?.profileConfirmed) return 'confirm_policy';
  if (!peopleStepDone(state)) return 'confirm_people';
  if (membersNeedingConditions(state).length > 0) return 'declare_conditions';
  if (pendingInsurerChecks(state).length > 0) return 'check_declared';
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
  return (state?.profileConfirmed ? 1 : 0) + decidedMembers + conditionAnswers + insurerAnswers + declarationsOf(state).length;
}

function declaredConditionText(state, member) {
  const labels = declarationsOf(state).filter(declaration => declaration.memberId === member.memberId).map(conditionLabelOf);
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
        // Age band arrives with RM2.3; null until then.
        ageBand: null,
        selfQuestion: suggestedRelation === 'self' ? wording.selfQuestion(member.displayName) : null,
      };
    }),
    edgeOptions: [{ value: 'add_person', label: wording.addPersonLabel, typedInput: 'member_name_fix', relationButtons: relationButtons() }],
  };
}

function conditionsView(state) {
  const wording = SETUP_WORDING.declare_conditions;
  return {
    prompt: null,
    why: wording.why,
    items: membersNeedingConditions(state).map(member => ({
      rowId: member.rowId,
      displayName: member.displayName,
      question: wording.prompt(member.displayName),
      kind: 'choose_many',
      buttons: conditionChips(),
      listed: declarationsOf(state)
        .filter(declaration => declaration.memberId === member.memberId && declaration.listed === true)
        .map(declaration => wording.listedHint(conditionLabelOf(declaration))),
      edgeOptions: [{ value: 'other', label: wording.otherLabel, typedInput: 'other_condition_label' }],
    })),
  };
}

function checkView(state) {
  const wording = SETUP_WORDING.check_declared;
  return {
    prompt: null,
    why: wording.why,
    items: pendingInsurerChecks(state).map(({ rowId, memberId, displayName, declaration }) => ({
      rowId,
      memberId,
      declarationId: declaration.declarationId,
      conditionId: declaration.conditionId,
      question: wording.prompt(displayName, conditionLabelOf(declaration)),
      kind: 'yes_no_unsure',
      buttons: yesNoUnsureButtons(),
    })),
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
  if (step === 'declare_conditions') {
    const view = conditionsView(state);
    return { ...base, ...view, prompt: view.items[0].question };
  }
  if (step === 'check_declared') {
    const view = checkView(state);
    return { ...base, ...view, prompt: view.items[0].question };
  }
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

function normaliseConditions(state, answers) {
  if (!hasOnlyKeys(answers, ['members'])) return reject(SETUP_RESULT_CODES.answerInvalid, 'unknown_field');
  const offered = membersNeedingConditions(state);
  if (!coversExactly(offered.map(row => row.rowId), answers.members, answer => answer?.rowId)) return reject(SETUP_RESULT_CODES.answerInvalid, 'rows_mismatch');
  let typed = false;
  const members = [];
  for (const answer of answers.members) {
    if (!hasOnlyKeys(answer, ['rowId', 'conditions', 'otherLabel']) || !Array.isArray(answer.conditions) || answer.conditions.length === 0) return reject(SETUP_RESULT_CODES.answerInvalid, 'conditions_invalid');
    const unique = [...new Set(answer.conditions)];
    if (unique.length !== answer.conditions.length || !unique.every(value => value === NO_CONDITION_VALUE || CONDITIONS.includes(value))) return reject(SETUP_RESULT_CODES.answerInvalid, 'conditions_invalid');
    // "None" excludes every other chip: a person cannot have no conditions and one at the same time.
    if (unique.includes(NO_CONDITION_VALUE) && unique.length > 1) return reject(SETUP_RESULT_CODES.answerInvalid, 'none_not_alone');
    const entry = { rowId: answer.rowId, conditions: unique };
    if (unique.includes('other')) {
      const label = validateTypedInput('other_condition_label', answer.otherLabel);
      if (!label.ok) return reject(SETUP_RESULT_CODES.answerInvalid, 'other_label_length');
      entry.otherLabel = label.text;
      typed = true;
    } else if (answer.otherLabel !== undefined) {
      return reject(SETUP_RESULT_CODES.answerInvalid, 'typed_not_allowed');
    }
    members.push(entry);
  }
  return { ok: true, normalised: { members }, typed };
}

function normaliseChecks(state, answers) {
  if (!hasOnlyKeys(answers, ['items'])) return reject(SETUP_RESULT_CODES.answerInvalid, 'unknown_field');
  // Keyed on the declaration, not on member and condition: one person can have two declarations of the same condition (two free-text
  // "other" ones), and each is its own question. A key shared by two questions could never be answered exactly once.
  const keyOf = item => item?.declarationId;
  const offered = pendingInsurerChecks(state).map(item => item.declaration.declarationId);
  if (offered.some(key => typeof key !== 'string') || !coversExactly(offered, answers.items, keyOf)) return reject(SETUP_RESULT_CODES.answerInvalid, 'rows_mismatch');
  const items = [];
  for (const item of answers.items) {
    if (!hasOnlyKeys(item, ['declarationId', 'answer']) || !CHECK_ANSWERS.includes(item.answer)) return reject(SETUP_RESULT_CODES.answerInvalid, 'answer_invalid');
    items.push({ declarationId: item.declarationId, answer: item.answer });
  }
  return { ok: true, normalised: { items }, typed: false };
}

function normalisePolicy(answers) {
  if (!hasOnlyKeys(answers, ['choice', 'candidateId']) || answers.choice !== 'confirm') return reject(SETUP_RESULT_CODES.answerInvalid, 'choice_invalid');
  // The candidate id is the one the screen showed. A missing or different one is not a bad answer shape but a stale screen, so the
  // service (which knows the current best candidate) refuses it with a conflict; the machine only checks the shape.
  const { candidateId } = answers;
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
    declare_conditions: () => normaliseConditions(state, answers),
    check_declared: () => normaliseChecks(state, answers),
  };
  const result = normalisers[step]();
  if (!result.ok) return result;
  // Typed text is legal only in the two typed inputs, and only when the person chose to type (inputKind 'typed').
  if (result.typed !== (inputKind === 'typed')) return reject(SETUP_RESULT_CODES.answerInvalid, 'input_kind_mismatch');
  return { ok: true, step, revision, answers: result.normalised };
}
