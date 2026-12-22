import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { criticalTriggers } from '../src/backend/database/postgres/schema-expectations.js';
import { buildStoredBlocks, serializeStoredBlocks } from '../src/features/input/index.js';
import { postgresTestOptions, useTestDatabase } from './support/postgres.mjs';
import { expectedPaidRetainUntil, expectedUnpaidRetainUntil } from './support/erasure-world.mjs';
import {
  assertConstraintRejects, assertTriggerRejects as rejects, at, earlier, hex, insert, later, one, proves, provenTriggers, seedObservation,
  seedParameter, seedWorld,
} from './support/postgres-fixtures.mjs';

// Every trigger gets at least one rejection (or, for AFTER triggers, the side effect) and one allowed path.
// Messages are the SQLite messages. proves() registers a trigger once both halves passed; the last test
// asserts that every critical trigger, and every trigger in the catalog, was proven.

async function worlds(t) {
  const { pool } = await useTestDatabase(t);
  const a = await seedWorld(pool, 'a');
  const b = await seedWorld(pool, 'b');
  return { pool, a, b };
}

async function addAdult(pool, household, key, { role = 'viewer', status = 'active' } = {}) {
  const adult = `adult-${key}`;
  await insert(pool, 'adult_users', { id: adult });
  await insert(pool, 'household_roles', { id: `role-${key}`, household_id: household, adult_user_id: adult, role, status });
  return adult;
}

test('audit events are append only; revocation marks the grant; outbox needs active consent', postgresTestOptions(), async t => {
  const { pool, a } = await worlds(t);

  const event = await insert(pool, 'audit_events', { household_id: a.household, case_id: a.case, event_hash: hex('1') });
  assert.ok(BigInt(event.id) > 0n, 'identity key is assigned');
  await rejects(pool.query("UPDATE audit_events SET action = 'changed'"), 'audit events are append only');
  await rejects(pool.query('DELETE FROM audit_events'), 'audit events are append only');
  await rejects(pool.query('TRUNCATE audit_events'), 'audit events are append only');
  assert.equal((await pool.query('UPDATE audit_events SET action = $1 WHERE false', ['none'])).rowCount, 0, 'row-level: no row, no fire');
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM audit_events')).n, 1);
  proves('audit_events_no_update', 'audit_events_no_delete', 'audit_events_no_truncate');

  await insert(pool, 'consent_grants', { id: 'consent-active', household_id: a.household, subject_adult_id: a.adult });
  await insert(pool, 'consent_grants', { id: 'consent-revoked', household_id: a.household, subject_adult_id: a.adult, revoked_at: later });
  await insert(pool, 'consent_grants', { id: 'consent-expired', household_id: a.household, subject_adult_id: a.adult, expires_at: at });
  await insert(pool, 'consent_grants', {
    id: 'consent-future', household_id: a.household, subject_adult_id: a.adult, expires_at: '2026-10-16T10:00:00.001Z',
  });
  const message = 'active consent is required for an integration action';
  await rejects(insert(pool, 'integration_outbox', { id: 'outbox-revoked', consent_grant_id: 'consent-revoked' }), message);
  await rejects(insert(pool, 'integration_outbox', { id: 'outbox-expired', consent_grant_id: 'consent-expired' }), message);
  await insert(pool, 'integration_outbox', { id: 'outbox-active', consent_grant_id: 'consent-active' });
  await insert(pool, 'integration_outbox', { id: 'outbox-future', consent_grant_id: 'consent-future' });
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM integration_outbox')).n, 2);
  proves('integration_outbox_requires_active_consent');

  await insert(pool, 'consent_grants', { id: 'consent-to-revoke', household_id: a.household, subject_adult_id: a.adult });
  await insert(pool, 'consent_grants', { id: 'consent-untouched', household_id: a.household, subject_adult_id: a.adult });
  await insert(pool, 'consent_revocations', { id: 'revocation-1', consent_grant_id: 'consent-to-revoke', revoked_by_adult_id: a.adult });
  assert.equal((await one(pool, "SELECT revoked_at FROM consent_grants WHERE id = 'consent-to-revoke'")).revoked_at, later);
  assert.equal((await one(pool, "SELECT revoked_at FROM consent_grants WHERE id = 'consent-untouched'")).revoked_at, null);
  await rejects(insert(pool, 'integration_outbox', { id: 'outbox-after-revoke', consent_grant_id: 'consent-to-revoke' }), message);
  proves('consent_revocations_mark_grant');
});

test('consent grants, scopes, cases and participants stay inside their household', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const second = await addAdult(pool, a.household, 'a2');

  const subjectMessage = 'consent subject must belong to the household';
  await rejects(insert(pool, 'consent_grants', { id: 'bad', household_id: a.household, subject_adult_id: b.adult }), subjectMessage);
  await insert(pool, 'consent_grants', { id: 'good', household_id: a.household, subject_adult_id: second });
  await rejects(pool.query('UPDATE consent_grants SET subject_adult_id = $1 WHERE id = $2', [b.adult, 'good']), subjectMessage);
  await pool.query('UPDATE consent_grants SET subject_adult_id = $1 WHERE id = $2', [a.adult, 'good']);
  await pool.query("UPDATE consent_grants SET notice_version = 'v2' WHERE id = 'good'");
  proves('consent_grants_household_subject_insert', 'consent_grants_household_subject_update');

  const resourceMessage = 'consent resource must belong to the grant household';
  const scope = (id, resource_type, resource_id, extra = {}) => insert(pool, 'consent_scopes', {
    id, consent_grant_id: a.consent, resource_type, resource_id, data_category: id, ...extra,
  });
  await rejects(scope('s-case-b', 'case', b.case), resourceMessage);
  await rejects(scope('s-doc-b', 'document', b.document), resourceMessage);
  await rejects(scope('s-policy-b', 'policy', b.policy), resourceMessage);
  await rejects(scope('s-case-missing', 'case', 'case-missing'), resourceMessage);
  await scope('s-case-a', 'case', a.case);
  await scope('s-doc-a', 'document', a.document);
  await scope('s-policy-a', 'policy', a.policy);
  await scope('s-case-null', 'case', null);
  await scope('s-voice-any', 'voice_call', 'anything');
  await scope('s-profile-any', 'profile_field', 'whatever');
  proves('consent_scopes_household_resource_insert');

  const immutable = 'consent scope resource references are immutable';
  await insert(pool, 'service_cases', {
    id: 'case-a2', household_id: a.household, subject_member_id: a.member, opened_by_adult_id: a.adult,
  });
  await rejects(pool.query("UPDATE consent_scopes SET resource_id = 'case-a2' WHERE id = 's-case-a'"), immutable);
  await rejects(pool.query("UPDATE consent_scopes SET resource_type = 'document' WHERE id = 's-case-a'"), immutable);
  await pool.query("UPDATE consent_scopes SET action = 'derive' WHERE id = 's-case-a'");
  await pool.query("UPDATE consent_scopes SET resource_id = resource_id WHERE id = 's-case-a'");
  proves('consent_scopes_resource_immutable');

  const viewerMessage = 'profile field recipient must be an active household viewer';
  const profile = (id, recipient, extra = {}) => scope(id, 'profile_field', null, { recipient, ...extra });
  await rejects(profile('p-outsider', b.adult), viewerMessage);
  await rejects(profile('p-unknown', 'adult-missing'), viewerMessage);
  const pending = await addAdult(pool, a.household, 'pending', { status: 'pending' });
  await rejects(profile('p-pending', pending), viewerMessage);
  await profile('p-viewer', second);
  await profile('p-no-recipient', null);
  await scope('s-doc-institution', 'document', a.document, { recipient: 'institution-x', data_category: 'inst' });
  await profile('p-update-target', null, { data_category: 'upd' });
  await rejects(pool.query('UPDATE consent_scopes SET recipient = $1 WHERE id = $2', [b.adult, 'p-update-target']), viewerMessage);
  await pool.query('UPDATE consent_scopes SET recipient = $1 WHERE id = $2', [second, 'p-update-target']);
  proves('consent_scopes_profile_viewer_insert', 'consent_scopes_profile_viewer_update');

  const caseMessage = 'case participants must belong to the household';
  const newCase = (id, extra) => insert(pool, 'service_cases', {
    id, household_id: a.household, subject_member_id: a.member, opened_by_adult_id: a.adult, ...extra,
  });
  await rejects(newCase('c-bad-member', { subject_member_id: b.member }), caseMessage);
  await rejects(newCase('c-bad-adult', { opened_by_adult_id: b.adult }), caseMessage);
  await newCase('c-good', { opened_by_adult_id: second });
  await rejects(pool.query('UPDATE service_cases SET subject_member_id = $1 WHERE id = $2', [b.member, 'c-good']), caseMessage);
  await rejects(pool.query('UPDATE service_cases SET opened_by_adult_id = $1 WHERE id = $2', [b.adult, 'c-good']), caseMessage);
  await pool.query('UPDATE service_cases SET opened_by_adult_id = $1 WHERE id = $2', [a.adult, 'c-good']);
  await pool.query("UPDATE service_cases SET status = 'closed' WHERE id = 'c-good'");
  proves('service_cases_household_refs_insert', 'service_cases_household_refs_update');

  const participantMessage = 'case participant must be household and consent scoped';
  const participant = extra => insert(pool, 'case_participants', { case_id: a.case, ...extra });
  await rejects(participant({ adult_user_id: b.adult }), participantMessage);
  await rejects(participant({ adult_user_id: second, consent_grant_id: a.consent }), participantMessage);
  await insert(pool, 'consent_grants', { id: 'consent-second', household_id: a.household, subject_adult_id: second });
  await participant({ adult_user_id: second, consent_grant_id: 'consent-second' });
  await participant({ adult_user_id: a.adult, participant_role: 'reviewer' });
  const refs = 'case participant references are immutable';
  await rejects(pool.query('UPDATE case_participants SET adult_user_id = $1 WHERE adult_user_id = $2', [a.adult, second]), refs);
  await rejects(pool.query('UPDATE case_participants SET consent_grant_id = NULL WHERE adult_user_id = $1', [second]), refs);
  await rejects(pool.query("UPDATE case_participants SET case_id = 'c-good' WHERE adult_user_id = $1", [second]), refs);
  await pool.query("UPDATE case_participants SET created_at = $1 WHERE adult_user_id = $2", [later, second]);
  proves('case_participants_household_refs_insert', 'case_participants_refs_immutable');
});

test('documents, policies and evidence are household and consent scoped', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const second = await addAdult(pool, a.household, 'a2');

  const docMessage = 'document must be household and active-consent scoped';
  const consent = (id, extra = {}) => insert(pool, 'consent_grants', { id, household_id: a.household, subject_adult_id: a.adult, ...extra });
  await consent('c-payment', { purpose: 'payment' });
  await consent('c-revoked', { revoked_at: later });
  await consent('c-expired', { expires_at: earlier });
  await consent('c-boundary', { expires_at: at });
  await consent('c-future', { expires_at: '2026-10-16T10:00:00.001Z' });
  await consent('c-garbage-expiry', { expires_at: 'not-a-date' });
  await consent('c-offset', { expires_at: '2026-10-16T15:30:00+05:30' });
  const doc = (id, consent_grant_id, extra = {}) => insert(pool, 'document_uploads', {
    id, household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id, ...extra,
  });
  await rejects(doc('d-purpose', 'c-payment'), docMessage);
  await rejects(doc('d-revoked', 'c-revoked'), docMessage);
  await rejects(doc('d-expired', 'c-expired'), docMessage);
  await rejects(doc('d-boundary', 'c-boundary'), docMessage);
  await rejects(doc('d-garbage', 'c-garbage-expiry'), docMessage);
  await rejects(doc('d-offset', 'c-offset'), docMessage);
  await rejects(doc('d-other-consent', b.consent), docMessage);
  await rejects(doc('d-other-case', a.consent, { case_id: b.case }), docMessage);
  await rejects(doc('d-missing-consent', 'consent-missing'), docMessage);
  await doc('d-future', 'c-future');
  await doc('d-no-case', a.consent, { case_id: null });
  proves('document_uploads_household_refs_insert');

  const pending = await doc('d-quarantined', a.consent, { malware_status: 'pending', encryption_status: 'required' });
  assert.equal(pending.lifecycle_state, 'active', 'RETURNING shows the row before the AFTER trigger');
  assert.equal((await one(pool, "SELECT lifecycle_state FROM document_uploads WHERE id = 'd-quarantined'")).lifecycle_state, 'quarantined');
  await doc('d-unencrypted', a.consent, { encryption_status: 'required' });
  assert.equal((await one(pool, "SELECT lifecycle_state FROM document_uploads WHERE id = 'd-unencrypted'")).lifecycle_state, 'quarantined');
  await doc('d-pending-scan', a.consent, { malware_status: 'pending' });
  assert.equal((await one(pool, "SELECT lifecycle_state FROM document_uploads WHERE id = 'd-pending-scan'")).lifecycle_state, 'quarantined');
  assert.equal((await one(pool, `SELECT lifecycle_state FROM document_uploads WHERE id = '${a.document}'`)).lifecycle_state, 'active');
  await doc('d-already-deleted', a.consent, { malware_status: 'pending', lifecycle_state: 'deleted' });
  assert.equal((await one(pool, "SELECT lifecycle_state FROM document_uploads WHERE id = 'd-already-deleted'")).lifecycle_state, 'deleted');
  proves('document_uploads_quarantine_after_insert');

  const immutable = 'document household and consent references are immutable';
  await rejects(pool.query('UPDATE document_uploads SET household_id = $1 WHERE id = $2', [b.household, a.document]), immutable);
  await rejects(pool.query('UPDATE document_uploads SET case_id = NULL WHERE id = $1', [a.document]), immutable);
  await rejects(pool.query('UPDATE document_uploads SET consent_grant_id = $1 WHERE id = $2', ['c-future', a.document]), immutable);
  await rejects(pool.query('UPDATE document_uploads SET uploaded_by_adult_id = $1 WHERE id = $2', [second, a.document]), immutable);
  await pool.query('UPDATE document_uploads SET case_id = case_id WHERE id = $1', [a.document]);
  await pool.query("UPDATE document_uploads SET original_filename = 'renamed.pdf' WHERE id = $1", [a.document]);
  proves('document_uploads_household_refs_immutable');

  const activation = 'document cannot activate before validation and protected storage';
  await rejects(pool.query("UPDATE document_uploads SET lifecycle_state = 'active' WHERE id = 'd-quarantined'"), activation);
  await rejects(pool.query("UPDATE document_uploads SET lifecycle_state = 'active', malware_status = 'clean' WHERE id = 'd-quarantined'"), activation);
  await rejects(pool.query("UPDATE document_uploads SET lifecycle_state = 'active', malware_status = 'blocked', encryption_status = 'fixture_only' WHERE id = 'd-quarantined'"), activation);
  await pool.query(`UPDATE document_uploads SET malware_status = 'not_scanned_fixture', encryption_status = 'fixture_only',
    lifecycle_state = 'active' WHERE id = 'd-quarantined'`);
  assert.equal((await one(pool, "SELECT lifecycle_state FROM document_uploads WHERE id = 'd-quarantined'")).lifecycle_state, 'active');
  proves('document_uploads_activation_guard');

  const policyMessage = 'policy source document must belong to the household';
  const policy = (id, extra) => insert(pool, 'policies', { id, household_id: a.household, ...extra });
  await rejects(policy('pol-bad', { source_document_id: b.document }), policyMessage);
  await rejects(policy('pol-missing', { source_document_id: 'document-missing' }), policyMessage);
  await policy('pol-good', { source_document_id: a.document });
  await policy('pol-none', {});
  proves('policies_household_source_insert');
  const policyImmutable = 'policy household and source references are immutable';
  await rejects(pool.query('UPDATE policies SET household_id = $1 WHERE id = $2', [b.household, 'pol-good']), policyImmutable);
  await rejects(pool.query('UPDATE policies SET source_document_id = $1 WHERE id = $2', ['d-future', 'pol-good']), policyImmutable);
  await pool.query("UPDATE policies SET verification_state = 'document_backed' WHERE id = 'pol-good'");
  await pool.query('UPDATE policies SET source_document_id = source_document_id WHERE id = $1', ['pol-good']);
  proves('policies_household_source_immutable');

  await insert(pool, 'household_members', { id: 'member-a2', household_id: a.household, member_kind: 'dependent' });
  const memberMessage = 'policy member references must belong to the household';
  const policyMember = extra => insert(pool, 'policy_members', { policy_id: a.policy, ...extra });
  await rejects(policyMember({ household_member_id: b.member }), memberMessage);
  await rejects(policyMember({ household_member_id: a.member, source_page_id: b.page }), memberMessage);
  await policyMember({ household_member_id: a.member, source_page_id: a.page });
  await policyMember({ household_member_id: 'member-a2' });
  proves('policy_members_household_refs_insert');
  const memberImmutable = 'policy member references are immutable';
  await rejects(pool.query("UPDATE policy_members SET household_member_id = 'member-a2' WHERE household_member_id = $1", [a.member]), memberImmutable);
  await rejects(pool.query('UPDATE policy_members SET source_page_id = NULL WHERE household_member_id = $1', [a.member]), memberImmutable);
  await pool.query("UPDATE policy_members SET membership_state = 'document_backed' WHERE household_member_id = $1", [a.member]);
  proves('policy_members_refs_immutable');

  const evidenceMessage = 'evidence references must belong to the household';
  const fact = (id, extra) => insert(pool, 'evidence_facts', { id, household_id: a.household, ...extra });
  await rejects(fact('f-case', { case_id: b.case }), evidenceMessage);
  await rejects(fact('f-policy', { policy_id: b.policy }), evidenceMessage);
  await rejects(fact('f-member', { subject_member_id: b.member }), evidenceMessage);
  await rejects(fact('f-page', { source_page_id: b.page }), evidenceMessage);
  await rejects(fact('f-adult', { statement_adult_id: b.adult }), evidenceMessage);
  await rejects(fact('f-supersedes-other-household', { supersedes_fact_id: b.fact }), evidenceMessage);
  await rejects(fact('f-supersedes-other-key', { supersedes_fact_id: a.fact, fact_key: 'different_key' }), evidenceMessage);
  await fact('f-superseding', { supersedes_fact_id: a.fact, case_id: a.case, policy_id: a.policy, subject_member_id: a.member, statement_adult_id: second });
  await fact('f-known', {
    case_id: a.case, epistemic_state: 'known', value_json: '5000', provenance_kind: 'document_page',
    evidence_kind: 'document', source_page_id: a.page,
  });
  proves('evidence_facts_household_refs_insert');
  const appendOnly = 'evidence facts are append only; add a superseding fact';
  await rejects(pool.query("UPDATE evidence_facts SET review_status = 'reviewed' WHERE id = 'f-known'"), appendOnly);
  await rejects(pool.query('UPDATE evidence_facts SET fact_key = fact_key'), appendOnly);
  await rejects(pool.query("DELETE FROM evidence_facts WHERE id = 'f-known'"), appendOnly);
  await rejects(pool.query('TRUNCATE evidence_facts CASCADE'), appendOnly);
  assert.equal((await pool.query('UPDATE evidence_facts SET fact_key = fact_key WHERE false')).rowCount, 0);
  proves('evidence_facts_provenance_immutable', 'evidence_facts_no_delete', 'evidence_facts_no_truncate');

  const conflictMessage = 'conflict facts must share a household and fact key';
  await fact('f-other-key', { fact_key: 'other_key' });
  await rejects(insert(pool, 'fact_conflicts', { id: 'x1', left_fact_id: a.fact, right_fact_id: b.fact }), conflictMessage);
  await rejects(insert(pool, 'fact_conflicts', { id: 'x2', left_fact_id: a.fact, right_fact_id: 'f-other-key' }), conflictMessage);
  await rejects(insert(pool, 'fact_conflicts', { id: 'x3', left_fact_id: a.fact, right_fact_id: 'f-superseding', fact_key: 'other_key' }), conflictMessage);
  await insert(pool, 'fact_conflicts', { id: 'x-ok', left_fact_id: a.fact, right_fact_id: 'f-superseding' });
  proves('fact_conflicts_same_fact_insert');

  const snapshotMessage = 'coverage graph case must belong to the household';
  await rejects(insert(pool, 'coverage_graph_snapshots', { id: 'snap-bad', household_id: a.household, case_id: b.case }), snapshotMessage);
  await insert(pool, 'coverage_graph_snapshots', { id: 'snap-1', household_id: a.household, case_id: a.case, version: 1 });
  await insert(pool, 'coverage_graph_snapshots', { id: 'snap-2', household_id: a.household, case_id: a.case, version: 2 });
  proves('coverage_graph_snapshots_household_case_insert');
  const snapshotImmutable = 'coverage graph household references are immutable';
  await rejects(pool.query("UPDATE coverage_graph_snapshots SET household_id = $1 WHERE id = 'snap-1'", [b.household]), snapshotImmutable);
  await rejects(pool.query("UPDATE coverage_graph_snapshots SET case_id = $1 WHERE id = 'snap-1'", [b.case]), snapshotImmutable);
  await pool.query("UPDATE coverage_graph_snapshots SET status = 'reviewed' WHERE id = 'snap-1'");
  proves('coverage_graph_snapshots_refs_immutable');

  const nodeMessage = 'graph source fact must belong to the snapshot household';
  const node = (id, snapshot_id, extra) => insert(pool, 'coverage_graph_nodes', { id, snapshot_id, ...extra });
  await rejects(node('n-bad', 'snap-1', { source_fact_id: b.fact }), nodeMessage);
  await node('n1', 'snap-1', { source_fact_id: a.fact });
  await node('n2', 'snap-1', {});
  await node('n3', 'snap-2', {});
  proves('coverage_graph_nodes_snapshot_fact_insert');
  const edgeMessage = 'graph edge references must belong to the snapshot';
  const edge = (id, extra) => insert(pool, 'coverage_graph_edges', { id, snapshot_id: 'snap-1', from_node_id: 'n1', to_node_id: 'n2', ...extra });
  await rejects(edge('e-cross', { to_node_id: 'n3' }), edgeMessage);
  await rejects(edge('e-wrong-snapshot', { snapshot_id: 'snap-2' }), edgeMessage);
  await rejects(edge('e-fact', { source_fact_id: b.fact }), edgeMessage);
  await edge('e-ok', { source_fact_id: a.fact });
  proves('coverage_graph_edges_snapshot_nodes_insert');

  const runMessage = 'workflow consent must belong to the case household';
  const run = (id, extra) => insert(pool, 'workflow_runs', { id, case_id: a.case, ...extra });
  await rejects(run('r-bad', { consent_grant_id: b.consent }), runMessage);
  await run('r-good', { consent_grant_id: a.consent });
  await run('r-none', {});
  proves('workflow_runs_household_consent_insert');
  const runImmutable = 'workflow case and consent references are immutable';
  await rejects(pool.query("UPDATE workflow_runs SET case_revision = 'r2' WHERE id = 'r-good'"), runImmutable);
  await rejects(pool.query("UPDATE workflow_runs SET consent_grant_id = NULL WHERE id = 'r-good'"), runImmutable);
  await rejects(pool.query("UPDATE workflow_runs SET case_id = $1 WHERE id = 'r-good'", [b.case]), runImmutable);
  await pool.query("UPDATE workflow_runs SET status = 'running' WHERE id = 'r-good'");
  await pool.query("UPDATE workflow_runs SET consent_grant_id = consent_grant_id WHERE id = 'r-good'");
  proves('workflow_runs_refs_immutable');

  const dependencyMessage = 'workflow dependency must belong to the same run';
  const task = (id, workflow_run_id) => insert(pool, 'workflow_tasks', { id, workflow_run_id });
  await task('t1', 'r-good');
  await task('t2', 'r-good');
  await task('t3', 'r-good');
  await task('t-other-run', 'r-none');
  const dependency = (child, parent) => insert(pool, 'workflow_task_dependencies', { workflow_task_id: child, depends_on_task_id: parent });
  await rejects(dependency('t1', 't-other-run'), dependencyMessage);
  await dependency('t1', 't2');
  await rejects(pool.query("UPDATE workflow_task_dependencies SET depends_on_task_id = 't-other-run' WHERE workflow_task_id = 't1'"), dependencyMessage);
  await pool.query("UPDATE workflow_task_dependencies SET depends_on_task_id = 't3' WHERE workflow_task_id = 't1'");
  proves('workflow_task_dependencies_same_run_insert', 'workflow_task_dependencies_same_run_update');
});

test('OCR jobs need an active protected document and current consent; pages match their job', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const ocrMessage = 'OCR requires an active protected document and current processing consent';
  const doc = (id, consent_grant_id, extra = {}) => insert(pool, 'document_uploads', {
    id, household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id, ...extra,
  });
  const consent = (id, extra = {}) => insert(pool, 'consent_grants', { id, household_id: a.household, subject_adult_id: a.adult, ...extra });
  const job = (id, document_upload_id, extra = {}) => insert(pool, 'ocr_jobs', { id, document_upload_id, ...extra });

  await doc('d-quarantined', a.consent, { malware_status: 'pending' });
  await rejects(job('j-quarantined', 'd-quarantined'), ocrMessage);
  await consent('c-later-revoked');
  await doc('d-revoked-consent', 'c-later-revoked');
  await job('j-before-revoke', 'd-revoked-consent');
  await pool.query("UPDATE consent_grants SET revoked_at = $1 WHERE id = 'c-later-revoked'", [later]);
  await rejects(job('j-revoked', 'd-revoked-consent'), ocrMessage);
  await consent('c-expiring', { expires_at: later });
  await doc('d-expiring', 'c-expiring');
  await rejects(job('j-after-expiry', 'd-expiring', { requested_at: later }), ocrMessage);
  await rejects(job('j-after-expiry-offset', 'd-expiring', { requested_at: '2026-10-16T17:00:00+05:30' }), ocrMessage);
  await job('j-before-expiry', 'd-expiring', { requested_at: '2026-10-16T10:59:59.999Z' });
  await consent('c-purpose-changed');
  await doc('d-purpose-changed', 'c-purpose-changed');
  await pool.query("UPDATE consent_grants SET purpose = 'payment' WHERE id = 'c-purpose-changed'");
  await rejects(job('j-purpose', 'd-purpose-changed'), ocrMessage);
  await rejects(job('j-missing-doc', 'document-missing'), ocrMessage);
  await job('j-fixture-doc', a.document);
  proves('ocr_jobs_document_ready_insert');

  const pageMessage = 'source page OCR job must belong to its document';
  const page = (id, document_upload_id, ocr_job_id, number) => insert(pool, 'source_pages', {
    id, document_upload_id, ocr_job_id, page_number: number, source_version: `v-${id}`,
  });
  await rejects(page('p-cross', a.document, b.ocr, 10), pageMessage);
  await page('p-ok', a.document, 'j-fixture-doc', 11);
  await page('p-no-job', a.document, null, 12);
  await rejects(pool.query("UPDATE source_pages SET ocr_job_id = $1 WHERE id = 'p-ok'", [b.ocr]), pageMessage);
  await rejects(pool.query("UPDATE source_pages SET document_upload_id = $1 WHERE id = 'p-ok'", [b.document]), pageMessage);
  await pool.query("UPDATE source_pages SET ocr_job_id = NULL WHERE id = 'p-ok'");
  await pool.query("UPDATE source_pages SET ocr_job_id = 'j-fixture-doc' WHERE id = 'p-ok'");
  await pool.query("UPDATE source_pages SET extraction_status = 'failed' WHERE id = 'p-ok'");
  proves('source_pages_ocr_document_match_insert', 'source_pages_ocr_document_match_update');
});

async function parameterWorld(t) {
  const { pool, a, b } = await worlds(t);
  await seedParameter(pool, a, 'one');
  let sequence = 0;
  const makeParameter = async () => {
    sequence += 1;
    const row = await insert(pool, 'coverage_parameter_records', {
      id: `parameter-extra-${sequence}`, workflow_run_id: a.run, household_id: a.household, case_id: a.case,
      subject_id: a.member, policy_id: a.policy, parameter_key: `a.extra_${sequence}`,
    });
    return row.id;
  };
  return { pool, a, b, makeParameter, first: 'parameter-one' };
}

test('coverage parameter records, observations and registry metadata are guarded', postgresTestOptions(), async t => {
  const { pool, a, b, first } = await parameterWorld(t);

  const scopeMessage = 'coverage parameter must match its workflow case and household';
  const record = (id, key, extra) => insert(pool, 'coverage_parameter_records', {
    id, workflow_run_id: a.run, household_id: a.household, case_id: a.case, subject_id: a.member, policy_id: a.policy,
    parameter_key: key, ...extra,
  });
  await rejects(record('r-case', 'a.k1', { case_id: b.case }), scopeMessage);
  await rejects(record('r-member', 'a.k2', { subject_id: b.member }), scopeMessage);
  await rejects(record('r-policy', 'a.k3', { policy_id: b.policy }), scopeMessage);
  await rejects(record('r-household', 'a.k4', { household_id: b.household }), scopeMessage);
  await record('r-ok', 'a.k5', {});
  proves('coverage_parameter_records_scope_insert');
  const identity = 'coverage parameter identity is immutable';
  await rejects(pool.query("UPDATE coverage_parameter_records SET parameter_key = 'a.changed' WHERE id = 'r-ok'"), identity);
  await rejects(pool.query('UPDATE coverage_parameter_records SET case_id = case_id WHERE id = $1', ['r-ok']), identity);
  await pool.query('UPDATE coverage_parameter_records SET applicable = 0, updated_at = $1 WHERE id = $2', [later, 'r-ok']);
  proves('coverage_parameter_records_identity_immutable');

  const sourceMessage = 'parameter observation source must match its case and document page';
  const observation = (id, extra = {}) => insert(pool, 'coverage_parameter_observations', {
    id, parameter_record_id: first, source_id: a.page, document_id: a.document, ...extra,
  });
  await insert(pool, 'document_uploads', {
    id: 'document-a2', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult,
    consent_grant_id: a.consent, storage_path: 'fixture/document-a2',
  });
  await rejects(observation('o-version', { version: 'version-9' }), sourceMessage);
  await rejects(observation('o-page', { page: '3' }), sourceMessage);
  await rejects(observation('o-page-text', { page: '02' }), sourceMessage);
  await rejects(observation('o-document', { document_id: 'document-a2' }), sourceMessage);
  await rejects(observation('o-other-source', { source_id: b.page }), sourceMessage);
  await observation('o-ok');
  proves('coverage_parameter_observations_source_insert');

  const activeMessage = 'parameter observations require an active document';
  await insert(pool, 'document_uploads', {
    id: 'document-quarantined', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult,
    consent_grant_id: a.consent, malware_status: 'pending',
  });
  await insert(pool, 'source_pages', { id: 'page-quarantined', document_upload_id: 'document-quarantined' });
  await rejects(observation('o-quarantined', { source_id: 'page-quarantined', document_id: 'document-quarantined' }), activeMessage);
  await rejects(observation('o-missing-document', { document_id: 'document-missing' }), activeMessage);
  proves('coverage_parameter_observations_active_document_insert');

  const reviewMessage = 'human review observations must be recorded by the assigned reviewer';
  await rejects(observation('o-review-stranger', { extraction_method: 'human_review', recorded_by: 'stranger' }), reviewMessage);
  await observation('o-review-ok', { extraction_method: 'human_review', recorded_by: a.adult });
  await pool.query("UPDATE human_reviews SET status = 'requested' WHERE id = $1", [a.review]);
  await rejects(observation('o-review-not-started', { extraction_method: 'human_review', recorded_by: a.adult }), reviewMessage);
  await pool.query("UPDATE human_reviews SET status = 'completed' WHERE id = $1", [a.review]);
  await observation('o-review-completed', { extraction_method: 'human_review', recorded_by: a.adult });
  await pool.query('UPDATE human_reviews SET reviewer_adult_id = NULL WHERE id = $1', [a.review]);
  await rejects(observation('o-review-no-reviewer', { extraction_method: 'human_review', recorded_by: a.adult }), reviewMessage);
  await observation('o-not-review-method', { recorded_by: 'anyone' });
  proves('coverage_parameter_observations_human_review_insert');

  const appendOnly = 'coverage parameter observations are append only';
  const redaction = "value_json = NULL, redacted_at = '2026-10-16T12:00:00.000Z', redaction_reason_code = 'requested'";
  await rejects(pool.query("UPDATE coverage_parameter_observations SET review_status = 'accepted' WHERE id = 'o-ok'"), appendOnly);
  await rejects(pool.query("UPDATE coverage_parameter_observations SET value_json = '1' WHERE id = 'o-ok'"), appendOnly);
  await rejects(pool.query(`UPDATE coverage_parameter_observations SET ${redaction}, source_digest = '${hex('f')}' WHERE id = 'o-ok'`), appendOnly);
  await rejects(pool.query(`UPDATE coverage_parameter_observations SET ${redaction}, recorded_by = 'someone' WHERE id = 'o-ok'`), appendOnly);
  await rejects(pool.query("UPDATE coverage_parameter_observations SET value_json = NULL, redacted_at = '2026-10-16T12:00:00.000Z' WHERE id = 'o-ok'"), appendOnly);
  await pool.query(`UPDATE coverage_parameter_observations SET ${redaction} WHERE id = 'o-ok'`);
  await rejects(pool.query("UPDATE coverage_parameter_observations SET redacted_at = NULL, redaction_reason_code = NULL WHERE id = 'o-ok'"), appendOnly);
  await rejects(pool.query("UPDATE coverage_parameter_observations SET redaction_reason_code = 'other' WHERE id = 'o-ok'"), appendOnly);
  proves('coverage_parameter_observations_no_update');
  await rejects(pool.query('DELETE FROM coverage_parameter_observations'), appendOnly);
  await rejects(pool.query('TRUNCATE coverage_parameter_observations CASCADE'), appendOnly);
  assert.equal((await pool.query("DELETE FROM coverage_parameter_observations WHERE id = 'nothing'")).rowCount, 0);
  proves('coverage_parameter_observations_no_delete', 'coverage_parameter_observations_no_truncate');

  await rejects(pool.query("UPDATE coverage_parameter_registry_pins SET pinned_at = '2026-10-16T12:00:00.000Z'"), 'registry pins are immutable');
  await rejects(pool.query('UPDATE coverage_parameter_registry_pins SET registry_version = registry_version'), 'registry pins are immutable');
  await rejects(pool.query('DELETE FROM coverage_parameter_registry_pins WHERE workflow_run_id = $1', [a.run]), 'registry pins are immutable');
  await insert(pool, 'workflow_runs', { id: 'run-second', case_id: a.case });
  await insert(pool, 'coverage_parameter_registry_pins', { workflow_run_id: 'run-second' });
  await rejects(pool.query('TRUNCATE coverage_parameter_registry_pins CASCADE'), 'registry pins are immutable');
  proves(
    'coverage_parameter_registry_pins_immutable', 'coverage_parameter_registry_pins_no_delete',
    'coverage_parameter_registry_pins_no_truncate',
  );
  await rejects(pool.query("UPDATE coverage_parameter_registry_versions SET registered_at = 'x'"), 'registry versions are immutable');
  await rejects(pool.query('DELETE FROM coverage_parameter_registry_versions'), 'registry versions are immutable');
  await pool.query("INSERT INTO coverage_parameter_registry_versions (version, registered_at) VALUES ('policy-parameters/v2', $1)", [at]);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM coverage_parameter_registry_versions')).n, 2);
  await rejects(pool.query('TRUNCATE coverage_parameter_registry_versions CASCADE'), 'registry versions are immutable');
  proves(
    'coverage_parameter_registry_versions_immutable', 'coverage_parameter_registry_versions_no_delete',
    'coverage_parameter_registry_versions_no_truncate',
  );
  await rejects(pool.query('UPDATE coverage_parameter_observation_rules SET requires_accepted = 0'), 'observation rules are immutable');
  await rejects(pool.query('DELETE FROM coverage_parameter_observation_rules'), 'observation rules are immutable');
  await pool.query(`INSERT INTO coverage_parameter_observation_rules
    (extraction_method, resolution_state, transition_authority, requires_accepted)
    VALUES ('human_report', 'unknown', 'deterministic', 0)`);
  await rejects(pool.query('TRUNCATE coverage_parameter_observation_rules'), 'observation rules are immutable');
  proves(
    'coverage_parameter_observation_rules_immutable', 'coverage_parameter_observation_rules_no_delete',
    'coverage_parameter_observation_rules_no_truncate',
  );
});

test('temporary tables cannot replace relations used by guard functions', postgresTestOptions(), async t => {
  const { pool } = await useTestDatabase(t);
  const client = await pool.connect();
  try {
    const world = await seedWorld(client, 'search-path');
    await client.query('UPDATE public.consent_grants SET revoked_at = $1 WHERE id = $2', [later, world.consent]);
    await client.query('CREATE TEMP TABLE consent_grants AS SELECT * FROM public.consent_grants');
    await client.query('UPDATE pg_temp.consent_grants SET revoked_at = NULL WHERE id = $1', [world.consent]);
    await rejects(insert(client, 'document_uploads', {
      id: 'document-temp-shadow', household_id: world.household, case_id: world.case,
      uploaded_by_adult_id: world.adult, consent_grant_id: world.consent,
    }), 'document must be household and active-consent scoped');
    assert.equal((await one(client, "SELECT count(*)::int AS n FROM public.document_uploads WHERE id = 'document-temp-shadow'")).n, 0);
  } finally {
    client.release();
  }
});

test('coverage parameter resolutions derive authority from the observation', postgresTestOptions(), async t => {
  const { pool, a, makeParameter } = await parameterWorld(t);
  const observe = (parameter, extra = {}) => seedObservation(pool, a, parameter, extra);
  const resolve = (parameter, extra) => insert(pool, 'coverage_parameter_resolutions', { parameter_record_id: parameter, ...extra });
  const supported = 'resolution state and authority are not supported by the observation';
  const own = 'resolved observation must belong to the parameter';

  // Observation must belong to the parameter.
  const p1 = await makeParameter();
  const p2 = await makeParameter();
  const o2 = await observe(p2, { id: 'o-p2' });
  await rejects(resolve(p1, {
    resolution_state: 'extracted_unverified', transition_authority: 'model', resolved_value_json: '1', resolved_observation_id: o2,
  }), own);
  const o1 = await observe(p1, { id: 'o-p1' });
  await resolve(p1, {
    resolution_state: 'extracted_unverified', transition_authority: 'model', resolved_value_json: '1', resolved_observation_id: o1,
  });
  await rejects(pool.query('UPDATE coverage_parameter_resolutions SET resolved_observation_id = $1 WHERE parameter_record_id = $2', [o2, p1]), own);
  await pool.query('UPDATE coverage_parameter_resolutions SET resolved_value_json = $1 WHERE parameter_record_id = $2', ['2', p1]);
  proves('coverage_parameter_resolutions_observation_insert', 'coverage_parameter_resolutions_observation_update');

  // Authority is a property of the evidence.
  const p3 = await makeParameter();
  const modelObservation = await observe(p3, { id: 'o-model' });
  const unreviewedHuman = await observe(p3, { id: 'o-human-unreviewed', extraction_method: 'human_review', recorded_by: a.adult });
  const acceptedHuman = await observe(p3, {
    id: 'o-human-accepted', extraction_method: 'human_review', recorded_by: a.adult, review_status: 'accepted',
  });
  const rejectedHuman = await observe(p3, {
    id: 'o-human-rejected', extraction_method: 'human_review', recorded_by: a.adult, review_status: 'rejected',
  });
  const attempt = (state, authority, observation) => resolve(p3, {
    resolution_state: state, transition_authority: authority, resolved_value_json: '1', resolved_observation_id: observation,
  });
  await rejects(attempt('proven', 'human_reviewer', modelObservation), supported);
  await rejects(attempt('calculated', 'deterministic', modelObservation), supported);
  await rejects(attempt('extracted_unverified', 'deterministic', modelObservation), supported);
  await rejects(attempt('proven', 'human_reviewer', unreviewedHuman), supported);
  await rejects(attempt('reported', 'human_reviewer', rejectedHuman), supported);
  await attempt('reported', 'human_reviewer', unreviewedHuman);
  await pool.query('DELETE FROM coverage_parameter_resolutions WHERE parameter_record_id = $1', [p3]);
  await attempt('proven', 'human_reviewer', acceptedHuman);
  proves('coverage_parameter_resolutions_authority_insert');

  await rejects(pool.query(
    'UPDATE coverage_parameter_resolutions SET resolution_state = $1, resolved_observation_id = $2 WHERE parameter_record_id = $3',
    ['proven', unreviewedHuman, p3],
  ), supported);
  await pool.query(
    'UPDATE coverage_parameter_resolutions SET resolution_state = $1, resolved_observation_id = $2 WHERE parameter_record_id = $3',
    ['reported', unreviewedHuman, p3],
  );
  proves('coverage_parameter_resolutions_authority_update');

  // A model cannot replace an established resolution.
  const noDowngrade = 'model authority cannot replace an established resolution';
  await pool.query(
    'UPDATE coverage_parameter_resolutions SET resolution_state = $1, resolved_observation_id = $2 WHERE parameter_record_id = $3',
    ['proven', acceptedHuman, p3],
  );
  await rejects(pool.query(
    'UPDATE coverage_parameter_resolutions SET resolution_state = $1, transition_authority = $2, resolved_observation_id = $3 WHERE parameter_record_id = $4',
    ['extracted_unverified', 'model', modelObservation, p3],
  ), noDowngrade);
  const p4 = await makeParameter();
  await resolve(p4, { resolution_state: 'not_permitted', transition_authority: 'deterministic' });
  await rejects(pool.query(
    "UPDATE coverage_parameter_resolutions SET resolution_state = 'unknown', transition_authority = 'model' WHERE parameter_record_id = $1", [p4],
  ), noDowngrade);
  const p5 = await makeParameter();
  const o5 = await observe(p5, { id: 'o-p5' });
  await resolve(p5, {
    resolution_state: 'extracted_unverified', transition_authority: 'model', resolved_value_json: '1', resolved_observation_id: o5,
  });
  await pool.query(
    "UPDATE coverage_parameter_resolutions SET resolution_state = 'unknown', resolved_value_json = NULL, resolved_observation_id = NULL WHERE parameter_record_id = $1", [p5],
  );
  proves('coverage_parameter_resolutions_model_no_downgrade');

  // not_permitted can only return to unknown.
  const exit = 'not_permitted can only return to unknown';
  await rejects(pool.query("UPDATE coverage_parameter_resolutions SET resolution_state = 'reported' WHERE parameter_record_id = $1", [p4]), exit);
  await rejects(pool.query("UPDATE coverage_parameter_resolutions SET resolution_state = 'conflicting' WHERE parameter_record_id = $1", [p4]), exit);
  await pool.query("UPDATE coverage_parameter_resolutions SET resolution_state = 'not_permitted', reason_code = 'again' WHERE parameter_record_id = $1", [p4]);
  await pool.query("UPDATE coverage_parameter_resolutions SET resolution_state = 'unknown' WHERE parameter_record_id = $1", [p4]);
  proves('coverage_parameter_resolutions_not_permitted_exit');
});

test('redaction withdraws resolutions and document erasure redacts observations', postgresTestOptions(), async t => {
  const { pool, a, makeParameter } = await parameterWorld(t);
  const observe = (parameter, extra = {}) => seedObservation(pool, a, parameter, extra);
  const resolve = (parameter, extra) => insert(pool, 'coverage_parameter_resolutions', { parameter_record_id: parameter, ...extra });
  const redact = id => pool.query(
    "UPDATE coverage_parameter_observations SET value_json = NULL, redacted_at = $2, redaction_reason_code = 'requested' WHERE id = $1",
    [id, '2026-10-16T12:00:00.000Z'],
  );

  const p1 = await makeParameter();
  const o1 = await observe(p1, { id: 'o-r1' });
  const o1b = await observe(p1, { id: 'o-r1b' });
  await resolve(p1, {
    resolution_state: 'extracted_unverified', transition_authority: 'model', resolved_value_json: '1', resolved_observation_id: o1,
  });
  const p2 = await makeParameter();
  const o2 = await observe(p2, { id: 'o-r2' });
  await resolve(p2, {
    resolution_state: 'extracted_unverified', transition_authority: 'model', resolved_value_json: '2', resolved_observation_id: o2,
  });
  const p3 = await makeParameter();
  await observe(p3, { id: 'o-r3' });
  await observe(p3, { id: 'o-r3b' });
  await resolve(p3, { resolution_state: 'conflicting', transition_authority: 'model' });

  await redact(o1b);
  assert.equal((await one(pool, 'SELECT resolution_state FROM coverage_parameter_resolutions WHERE parameter_record_id = $1', [p1])).resolution_state,
    'extracted_unverified', 'redacting an unrelated observation leaves the resolution');
  await redact(o1);
  const reset = await one(pool, 'SELECT * FROM coverage_parameter_resolutions WHERE parameter_record_id = $1', [p1]);
  assert.deepEqual(
    { state: reset.resolution_state, value: reset.resolved_value_json, observation: reset.resolved_observation_id, reason: reset.reason_code,
      authority: reset.transition_authority, by: reset.updated_by, at: reset.updated_at },
    { state: 'unknown', value: null, observation: null, reason: 'source_redacted', authority: 'deterministic',
      by: 'privacy-redaction', at: '2026-10-16T12:00:00.000Z' },
  );
  assert.equal((await one(pool, 'SELECT resolution_state FROM coverage_parameter_resolutions WHERE parameter_record_id = $1', [p2])).resolution_state,
    'extracted_unverified', 'another parameter is untouched');
  await redact('o-r3');
  assert.equal((await one(pool, 'SELECT reason_code FROM coverage_parameter_resolutions WHERE parameter_record_id = $1', [p3])).reason_code,
    'source_redacted', 'a conflict built from the parameter is withdrawn');
  proves('coverage_parameter_observations_redaction_resets_resolution');

  // Document erasure: a deletion request redacts every observation of the document, and chains into the reset.
  await insert(pool, 'document_uploads', {
    id: 'document-erase', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult,
    consent_grant_id: a.consent, storage_path: 'fixture/erase',
  });
  await insert(pool, 'source_pages', { id: 'page-erase', document_upload_id: 'document-erase' });
  const erased = await observe(p2, { id: 'o-erase', source_id: 'page-erase', document_id: 'document-erase' });
  await pool.query('UPDATE coverage_parameter_resolutions SET resolved_observation_id = $1 WHERE parameter_record_id = $2', [erased, p2]);
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'quarantined' WHERE id = 'document-erase'");
  assert.equal((await one(pool, "SELECT redacted_at FROM coverage_parameter_observations WHERE id = 'o-erase'")).redacted_at, null,
    'quarantine is not erasure');
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'deletion_requested' WHERE id = 'document-erase'");
  const row = await one(pool, "SELECT value_json, redacted_at, redaction_reason_code FROM coverage_parameter_observations WHERE id = 'o-erase'");
  assert.equal(row.value_json, null);
  assert.equal(row.redaction_reason_code, 'document_erasure');
  assert.match(row.redacted_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal((await one(pool, 'SELECT resolution_state FROM coverage_parameter_resolutions WHERE parameter_record_id = $1', [p2])).resolution_state,
    'unknown', 'the resolution relying on the erased value is withdrawn');
  const other = await observe(p3, { id: 'o-other-document' });
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'deletion_requested' WHERE id = 'document-erase'");
  assert.equal((await one(pool, 'SELECT redacted_at FROM coverage_parameter_observations WHERE id = $1', [other])).redacted_at, null,
    'observations of another document are untouched');
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'deleted' WHERE id = 'document-erase'");
  assert.equal((await one(pool, "SELECT redaction_reason_code FROM coverage_parameter_observations WHERE id = 'o-erase'")).redaction_reason_code, 'document_erasure');
  proves('coverage_parameter_observations_redact_on_document_erasure');
});

test('evidence facts allow only the redaction update; document erasure redacts them', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const appendOnly = 'evidence facts are append only; add a superseding fact';
  const documentFact = id => insert(pool, 'evidence_facts', {
    id, household_id: a.household, case_id: a.case, policy_id: a.policy, subject_member_id: a.member,
    epistemic_state: 'known', value_json: '{"limit":5000}', evidence_kind: 'document', provenance_kind: 'document_page',
    source_page_id: a.page, source_locator: 'page 3, table 2', institutional_source_ref: 'ref-1',
    calculation_method: 'none', permitted_viewers_json: '["adult-a"]', effective_at: at,
    statement_adult_id: a.adult, review_status: 'unreviewed', subject_confirmation_state: 'not_applicable',
  });
  const redaction = {
    epistemic_state: "'unknown'", value_json: 'NULL', source_page_id: 'NULL', source_locator: 'NULL',
    institutional_source_ref: 'NULL', calculation_method: 'NULL', permitted_viewers_json: 'NULL', effective_at: 'NULL',
    redacted_at: `'${later}'`, redaction_reason_code: "'consent_revoked'",
  };
  const erase = (overrides = {}) => Object.entries({ ...redaction, ...overrides }).map(([column, value]) => `${column} = ${value}`).join(', ');
  await documentFact('f-redact');

  // Redaction plus any change to an immutable column is rejected.
  const immutable = {
    id: "'f-renamed'", household_id: `'${b.household}'`, case_id: 'NULL', policy_id: 'NULL', subject_member_id: 'NULL',
    fact_key: "'other_key'", evidence_kind: "'fixture'", provenance_kind: "'fixture'", statement_adult_id: 'NULL',
    asserted_by: "'someone-else'", observed_at: `'${later}'`, retrieved_at: `'${later}'`, confidence_basis_points: '1',
    review_status: "'reviewed'", subject_confirmation_state: "'confirmed'", expires_at: `'${later}'`,
    supersedes_fact_id: `'${a.fact}'`, created_at: `'${later}'`,
  };
  for (const [column, value] of Object.entries(immutable)) {
    await rejects(pool.query(`UPDATE evidence_facts SET ${erase({ [column]: value })} WHERE id = 'f-redact'`), appendOnly);
  }
  // A partial redaction is rejected: every value-bearing column must be erased and the state UNKNOWN.
  const retained = {
    value_json: "'5000'", source_page_id: `'${a.page}'`, source_locator: "'page 3'", institutional_source_ref: "'ref-1'",
    calculation_method: "'none'", permitted_viewers_json: "'[]'", effective_at: `'${at}'`, epistemic_state: "'conflict'",
    redacted_at: 'NULL', redaction_reason_code: 'NULL',
  };
  for (const [column, value] of Object.entries(retained)) {
    await rejects(pool.query(`UPDATE evidence_facts SET ${erase({ [column]: value })} WHERE id = 'f-redact'`), appendOnly);
  }
  for (const value of ["''", "'yesterday'", "'2026-10-18T12:00:00Z'", "'2026-10-18T12:00:00.000Zjunk'", "'2026-13-01T00:00:00.000Z'", "'2026-10-18T25:00:00.000Z'"]) {
    // The 006 format trigger (P0001) runs before the 005 CHECK (23514); either rejects.
    await assert.rejects(pool.query(`UPDATE evidence_facts SET ${erase({ redacted_at: value })} WHERE id = 'f-redact'`),
      error => ['23514', 'P0001'].includes(error.code));
  }
  // A value the 005 CHECK accepts (seconds without milliseconds) is rejected by the 006 trigger.
  await rejects(pool.query(`UPDATE evidence_facts SET ${erase({ redacted_at: "'2026-10-18T12:00:00Z'" })} WHERE id = 'f-redact'`),
    'evidence fact redaction time must be ISO-8601 UTC with milliseconds');
  proves('evidence_facts_redaction_format_update');
  await pool.query(`UPDATE evidence_facts SET ${erase()} WHERE id = 'f-redact'`);
  const redacted = await one(pool, "SELECT * FROM evidence_facts WHERE id = 'f-redact'");
  assert.equal(redacted.epistemic_state, 'unknown');
  assert.equal(redacted.value_json, null);
  assert.equal(redacted.source_page_id, null);
  assert.equal(redacted.redaction_reason_code, 'consent_revoked');
  assert.equal(redacted.fact_key, 'room_limit', 'provenance and identity survive');
  assert.equal(redacted.statement_adult_id, a.adult);
  // A redacted fact is final.
  await rejects(pool.query(`UPDATE evidence_facts SET redacted_at = '${at}' WHERE id = 'f-redact'`), appendOnly);
  await rejects(pool.query("UPDATE evidence_facts SET redaction_reason_code = 'other' WHERE id = 'f-redact'"), appendOnly);
  await rejects(pool.query("DELETE FROM evidence_facts WHERE id = 'f-redact'"), appendOnly);
  proves('evidence_facts_provenance_immutable');

  const insertedRedacted = 'evidence facts cannot be inserted redacted';
  await rejects(insert(pool, 'evidence_facts', {
    id: 'f-born-redacted', household_id: a.household, redacted_at: at, redaction_reason_code: 'consent_revoked',
  }), insertedRedacted);
  await insert(pool, 'evidence_facts', { id: 'f-born-plain', household_id: a.household });
  proves('evidence_facts_redaction_insert');

  // Document erasure redacts facts sourced from the document's pages, and only those.
  await insert(pool, 'document_uploads', {
    id: 'document-fact-erase', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult,
    consent_grant_id: a.consent, storage_path: 'fixture/fact-erase',
  });
  await insert(pool, 'source_pages', { id: 'page-fact-erase', document_upload_id: 'document-fact-erase' });
  await insert(pool, 'evidence_facts', {
    id: 'f-erase', household_id: a.household, epistemic_state: 'known', value_json: '7', evidence_kind: 'document',
    provenance_kind: 'document_page', source_page_id: 'page-fact-erase', source_locator: 'p1',
  });
  await documentFact('f-other-document');
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'quarantined' WHERE id = 'document-fact-erase'");
  assert.equal((await one(pool, "SELECT redacted_at FROM evidence_facts WHERE id = 'f-erase'")).redacted_at, null,
    'quarantine is not erasure');
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'deletion_requested' WHERE id = 'document-fact-erase'");
  const row = await one(pool, "SELECT * FROM evidence_facts WHERE id = 'f-erase'");
  assert.equal(row.value_json, null);
  assert.equal(row.source_page_id, null);
  assert.equal(row.source_locator, null);
  assert.equal(row.epistemic_state, 'unknown');
  assert.equal(row.redaction_reason_code, 'document_erasure');
  assert.match(row.redacted_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal((await one(pool, "SELECT redacted_at FROM evidence_facts WHERE id = 'f-other-document'")).redacted_at, null,
    'facts of another document are untouched');
  // A direct move to deleted is erasure too.
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'deleted' WHERE id = $1", [a.document]);
  const deleted = await one(pool, "SELECT * FROM evidence_facts WHERE id = 'f-other-document'");
  assert.equal(deleted.value_json, null);
  assert.equal(deleted.source_page_id, null);
  assert.equal(deleted.redaction_reason_code, 'document_erasure');
  proves('evidence_facts_redact_on_document_erasure');

  // Erasure has started: a new fact cannot cite those pages; a live document still can.
  const erasedMessage = 'evidence facts cannot cite an erased document';
  const cite = (id, source_page_id) => insert(pool, 'evidence_facts', {
    id, household_id: a.household, epistemic_state: 'known', value_json: '7', evidence_kind: 'document',
    provenance_kind: 'document_page', source_page_id,
  });
  await rejects(cite('f-after-request', 'page-fact-erase'), erasedMessage);
  await rejects(cite('f-after-delete', a.page), erasedMessage);
  await insert(pool, 'document_uploads', {
    id: 'document-fact-live', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult,
    consent_grant_id: a.consent, storage_path: 'fixture/fact-live',
  });
  await insert(pool, 'source_pages', { id: 'page-fact-live', document_upload_id: 'document-fact-live' });
  await cite('f-live', 'page-fact-live');
  proves('evidence_facts_erased_document_insert');
});

test('policy structuring runs and proposals stay scoped, append only and erase with their document', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const run = (id, extra = {}) => insert(pool, 'policy_structuring_runs', {
    id, household_id: a.household, case_id: a.case, workflow_run_id: a.run, document_id: a.document, ...extra,
  });
  const runScope = 'policy structuring run must match its workflow case, household and document';
  await rejects(run('sr-other-household', { household_id: b.household }), runScope);
  await rejects(run('sr-other-document', { document_id: b.document }), runScope);
  await rejects(run('sr-other-run', { workflow_run_id: b.run }), runScope);
  await run('sr-1');
  proves('policy_structuring_runs_scope_insert');
  await rejects(run('sr-erased', { pipeline_version: 'policy-structuring/v2', erased_at: later, erasure_reason_code: 'consent_revoked' }),
    'policy structuring runs cannot be inserted erased');
  proves('policy_structuring_runs_erased_insert');
  // The live identity is unique.
  await assert.rejects(run('sr-duplicate'), error => error.code === '23505');

  const proposal = (id, extra = {}) => insert(pool, 'proposed_parameters', {
    id, structuring_run_id: 'sr-1', household_id: a.household, document_id: a.document, source_page_id: a.page, ...extra,
  });
  const proposalScope = 'proposed parameter must match its structuring run, household and document page';
  await rejects(proposal('pp-household', { household_id: b.household }), proposalScope);
  await rejects(proposal('pp-page', { source_page_id: b.page }), proposalScope);
  await rejects(proposal('pp-page-number', { page: 3 }), proposalScope);
  await proposal('pp-1');
  await proposal('pp-2');
  proves('proposed_parameters_scope_insert');
  const initial = 'proposed parameters are inserted pending review and unredacted';
  await rejects(proposal('pp-accepted', { status: 'accepted' }), initial);
  await rejects(proposal('pp-redacted', { label: null, value_json: null, redacted_at: later, redaction_reason_code: 'consent_revoked' }), initial);
  proves('proposed_parameters_initial_state_insert');

  const appendOnly = 'proposed parameters are append only';
  await rejects(pool.query("UPDATE proposed_parameters SET label = 'changed' WHERE id = 'pp-1'"), appendOnly);
  await rejects(pool.query("UPDATE proposed_parameters SET proposed_key = 'other_key', status = 'accepted' WHERE id = 'pp-1'"), appendOnly);
  await rejects(pool.query(`UPDATE proposed_parameters SET label = NULL, value_json = NULL, redacted_at = '${later}',
    redaction_reason_code = 'consent_revoked', status = 'accepted' WHERE id = 'pp-1'`), appendOnly);
  await pool.query("UPDATE proposed_parameters SET status = 'accepted' WHERE id = 'pp-1'");
  await pool.query(`UPDATE proposed_parameters SET label = NULL, value_json = NULL, redacted_at = '${later}',
    redaction_reason_code = 'consent_revoked' WHERE id = 'pp-1'`);
  await rejects(pool.query("UPDATE proposed_parameters SET status = 'rejected' WHERE id = 'pp-1'"), appendOnly);
  await rejects(pool.query("DELETE FROM proposed_parameters WHERE id = 'pp-2'"), appendOnly);
  await rejects(pool.query('TRUNCATE proposed_parameters'), appendOnly);
  proves('proposed_parameters_no_update', 'proposed_parameters_no_delete', 'proposed_parameters_no_truncate');

  const runAppendOnly = 'policy structuring runs are append only';
  await rejects(pool.query("UPDATE policy_structuring_runs SET counts_json = '{}' WHERE id = 'sr-1'"), runAppendOnly);
  await rejects(pool.query(`UPDATE policy_structuring_runs SET erased_at = '${later}', erasure_reason_code = 'consent_revoked',
    counts_json = '{}' WHERE id = 'sr-1'`), runAppendOnly);
  await rejects(pool.query("DELETE FROM policy_structuring_runs WHERE id = 'sr-1'"), runAppendOnly);
  await rejects(pool.query('TRUNCATE policy_structuring_runs CASCADE'), runAppendOnly);
  // An erased identity frees the slot; an erased run takes no proposals.
  await insert(pool, 'document_uploads', {
    id: 'document-structure-live', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult,
    consent_grant_id: a.consent, storage_path: 'fixture/structure-live',
  });
  await insert(pool, 'source_pages', { id: 'page-structure-live', document_upload_id: 'document-structure-live' });
  await run('sr-live', { document_id: 'document-structure-live' });
  await pool.query(`UPDATE policy_structuring_runs SET erased_at = '${later}', erasure_reason_code = 'consent_revoked' WHERE id = 'sr-live'`);
  await rejects(pool.query(`UPDATE policy_structuring_runs SET erased_at = '${at}', erasure_reason_code = 'consent_revoked' WHERE id = 'sr-live'`), runAppendOnly);
  proves('policy_structuring_runs_no_update', 'policy_structuring_runs_no_delete', 'policy_structuring_runs_no_truncate');
  await rejects(proposal('pp-erased-run', {
    structuring_run_id: 'sr-live', document_id: 'document-structure-live', source_page_id: 'page-structure-live',
  }), proposalScope);
  await run('sr-live-2', { document_id: 'document-structure-live' });

  // Document erasure: proposals redacted, runs stamped erased; other documents untouched.
  await proposal('pp-live', { structuring_run_id: 'sr-live-2', document_id: 'document-structure-live', source_page_id: 'page-structure-live' });
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'quarantined' WHERE id = 'document-structure-live'");
  assert.equal((await one(pool, "SELECT redacted_at FROM proposed_parameters WHERE id = 'pp-live'")).redacted_at, null, 'quarantine is not erasure');
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'deletion_requested' WHERE id = 'document-structure-live'");
  const erasedProposal = await one(pool, "SELECT * FROM proposed_parameters WHERE id = 'pp-live'");
  assert.equal(erasedProposal.label, null);
  assert.equal(erasedProposal.value_json, null);
  assert.equal(erasedProposal.redaction_reason_code, 'document_erasure');
  assert.match(erasedProposal.redacted_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const erasedRun = await one(pool, "SELECT erased_at, erasure_reason_code FROM policy_structuring_runs WHERE id = 'sr-live-2'");
  assert.equal(erasedRun.erasure_reason_code, 'document_erasure');
  assert.equal((await one(pool, "SELECT erasure_reason_code FROM policy_structuring_runs WHERE id = 'sr-live'")).erasure_reason_code,
    'consent_revoked', 'an earlier erasure stamp is kept');
  assert.equal((await one(pool, "SELECT redacted_at FROM proposed_parameters WHERE id = 'pp-2'")).redacted_at, null, 'other documents untouched');
  proves('policy_structuring_erase_on_document_erasure');

  // Inactive documents take neither runs nor proposals.
  await rejects(run('sr-inactive', { document_id: 'document-structure-live', pipeline_version: 'policy-structuring/v3' }),
    'policy structuring requires an active document');
  proves('policy_structuring_runs_active_document_insert');
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'quarantined' WHERE id = $1", [a.document]);
  await rejects(proposal('pp-inactive'), 'proposed parameters require an active document');
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'active' WHERE id = $1", [a.document]);
  await proposal('pp-active-again');
  proves('proposed_parameters_active_document_insert');
});

test('policy structuring jobs stay scoped, start active, keep identity and final status, and erase with their document', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const job = (id, extra = {}) => insert(pool, 'policy_structuring_jobs', {
    id, household_id: a.household, case_id: a.case, workflow_run_id: a.run, document_id: a.document, consent_grant_id: a.consent, ...extra,
  });
  const scope = 'policy structuring job must start active and match its case, household, document and grant';
  await rejects(job('job-other-household', { household_id: b.household }), scope);
  await rejects(job('job-other-document', { document_id: b.document }), scope);
  await rejects(job('job-other-grant', { consent_grant_id: b.consent }), scope);
  await rejects(job('job-finished', { status: 'committed', finished_at: at }), scope);
  await rejects(job('job-erased', { erased_at: later, erasure_reason_code: 'consent_revoked' }), scope);
  await job('job-1');
  proves('policy_structuring_jobs_scope_insert');
  // One active attempt per (workflow run, document); attempts are unique.
  await assert.rejects(job('job-second-running', { attempt: 2 }), error => error.code === '23505');

  const appendOnly = 'policy structuring jobs are append only';
  await rejects(pool.query("UPDATE policy_structuring_jobs SET attempt = 5 WHERE id = 'job-1'"), appendOnly);
  await rejects(pool.query(`UPDATE policy_structuring_jobs SET document_id = '${b.document}' WHERE id = 'job-1'`), appendOnly);
  await pool.query(`UPDATE policy_structuring_jobs SET status = 'interrupted', finished_at = '${later}', updated_at = '${later}' WHERE id = 'job-1'`);
  await rejects(pool.query(`UPDATE policy_structuring_jobs SET status = 'running', finished_at = NULL WHERE id = 'job-1'`), appendOnly);
  await rejects(pool.query("UPDATE policy_structuring_jobs SET error_code = 'CHANGED' WHERE id = 'job-1'"), appendOnly);
  await pool.query(`UPDATE policy_structuring_jobs SET erased_at = '${later}', erasure_reason_code = 'consent_revoked' WHERE id = 'job-1'`);
  await rejects(pool.query(`UPDATE policy_structuring_jobs SET erased_at = '${at}', erasure_reason_code = 'consent_revoked' WHERE id = 'job-1'`), appendOnly);
  await rejects(pool.query("DELETE FROM policy_structuring_jobs WHERE id = 'job-1'"), appendOnly);
  await rejects(pool.query('TRUNCATE policy_structuring_jobs'), appendOnly);
  proves('policy_structuring_jobs_no_update', 'policy_structuring_jobs_no_delete', 'policy_structuring_jobs_no_truncate');

  await job('job-2', { attempt: 2 });
  await insert(pool, 'policy_structuring_jobs', {
    id: 'job-b', household_id: b.household, case_id: b.case, workflow_run_id: b.run, document_id: b.document, consent_grant_id: b.consent,
  });
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'quarantined' WHERE id = $1", [a.document]);
  assert.equal((await one(pool, "SELECT erased_at FROM policy_structuring_jobs WHERE id = 'job-2'")).erased_at, null, 'quarantine is not erasure');
  await pool.query("UPDATE document_uploads SET lifecycle_state = 'deletion_requested' WHERE id = $1", [a.document]);
  const erased = await one(pool, "SELECT status, erasure_reason_code FROM policy_structuring_jobs WHERE id = 'job-2'");
  assert.deepEqual(erased, { status: 'running', erasure_reason_code: 'document_erasure' }, 'status kept, stamp set');
  assert.equal((await one(pool, "SELECT erasure_reason_code FROM policy_structuring_jobs WHERE id = 'job-1'")).erasure_reason_code,
    'consent_revoked', 'an earlier erasure stamp is kept');
  assert.equal((await one(pool, "SELECT erased_at FROM policy_structuring_jobs WHERE id = 'job-b'")).erased_at, null, 'other documents untouched');
  proves('policy_structuring_jobs_erase_on_document_erasure');
});

test('stored OCR blocks need page text and a live document, are immutable and erase with text or document', postgresTestOptions(), async t => {
  const { pool, a } = await worlds(t);
  const blocks = page => serializeStoredBlocks(page, buildStoredBlocks([{ text: `text ${page}`, tag: 'paragraph', readingOrder: 1 }], `text ${page}`));
  const page = (id, number, extra = {}) => insert(pool, 'source_pages', {
    id, document_upload_id: a.document, ocr_job_id: a.ocr, page_number: number, source_version: 'version-blocks',
    extracted_text: `text ${number}`, blocks_json: blocks(number), ...extra,
  });
  const insertMessage = 'source page blocks require page text and a live document';
  await rejects(page('pb-no-text', 10, { extracted_text: null }), insertMessage);
  await page('pb-1', 11);
  await page('pb-2', 12);
  await page('pb-v1', 13, { blocks_json: null });
  await page('pb-v1-no-text', 14, { extracted_text: null, blocks_json: null });
  proves('source_pages_blocks_insert');

  const immutable = 'source page blocks are immutable; only erasure may clear them';
  await rejects(pool.query("UPDATE source_pages SET blocks_json = $1 WHERE id = 'pb-1'", [blocks(12)]), immutable);
  await rejects(pool.query("UPDATE source_pages SET blocks_json = $1 WHERE id = 'pb-v1'", [blocks(13)]), immutable);
  await pool.query("UPDATE source_pages SET blocks_json = blocks_json WHERE id = 'pb-1'");
  // Narrowed (014/011): a v1 page takes blocks once, only from a succeeded knowvia.ocr.v2 upgrade job of
  // the same document version, with its text unchanged; the upgrade job is set once with the blocks.
  await pool.query("UPDATE document_uploads SET source_version = 'version-blocks' WHERE id = $1", [a.document]);
  await insert(pool, 'ocr_jobs', { id: 'ocr-upgrade-running', document_upload_id: a.document, status: 'processing', contract_version: 'knowvia.ocr.v2' });
  await insert(pool, 'ocr_jobs', { id: 'ocr-upgrade', document_upload_id: a.document, status: 'succeeded', contract_version: 'knowvia.ocr.v2' });
  const upgradeJob = 'source page blocks upgrade job is set once with its blocks';
  const fill = (job, id = 'pb-v1') => pool.query('UPDATE source_pages SET blocks_json = $1, blocks_upgrade_job_id = $2 WHERE id = $3', [blocks(13), job, id]);
  await rejects(fill(a.ocr), immutable);
  await rejects(fill('ocr-upgrade-running'), immutable);
  await rejects(pool.query("UPDATE source_pages SET blocks_upgrade_job_id = 'ocr-upgrade' WHERE id = 'pb-v1'"), upgradeJob);
  await rejects(pool.query("UPDATE source_pages SET blocks_json = $1, blocks_upgrade_job_id = 'ocr-upgrade', extracted_text = 'changed' WHERE id = 'pb-v1'", [blocks(13)]), immutable);
  await fill('ocr-upgrade');
  await rejects(pool.query("UPDATE source_pages SET blocks_json = $1 WHERE id = 'pb-v1'", [blocks(12)]), immutable);
  await rejects(pool.query("UPDATE source_pages SET blocks_upgrade_job_id = 'ocr-upgrade-running' WHERE id = 'pb-v1'"), upgradeJob);
  proves('source_pages_blocks_immutable', 'source_pages_blocks_upgrade_job_immutable');

  await pool.query("UPDATE source_pages SET extracted_text = NULL WHERE id = 'pb-1'");
  assert.equal((await one(pool, "SELECT blocks_json FROM source_pages WHERE id = 'pb-1'")).blocks_json, null);
  assert.notEqual((await one(pool, "SELECT blocks_json FROM source_pages WHERE id = 'pb-2'")).blocks_json, null, 'other pages untouched');
  await rejects(pool.query("UPDATE source_pages SET blocks_json = $1 WHERE id = 'pb-1'", [blocks(11)]), immutable);
  proves('source_pages_blocks_erase_with_text');

  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['quarantined', a.document]);
  assert.notEqual((await one(pool, "SELECT blocks_json FROM source_pages WHERE id = 'pb-2'")).blocks_json, null, 'quarantine is not erasure');
  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['deletion_requested', a.document]);
  assert.equal((await one(pool, "SELECT count(*)::int AS n FROM source_pages WHERE blocks_json IS NOT NULL")).n, 0);
  await rejects(page('pb-erased', 15), insertMessage);
  proves('source_pages_blocks_erase_on_document_erasure');
});

test('policy clauses and answers stay scoped, immutable and erase with their document', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const scope = 'policy clause must match an active document of its case and household';
  await rejects(insert(pool, 'policy_clauses', { id: 'pc-foreign', household_id: b.household, case_id: b.case, document_id: a.document }), scope);
  await rejects(insert(pool, 'policy_clauses', { id: 'pc-wrong-case', household_id: a.household, case_id: b.case, document_id: a.document }), scope);
  await insert(pool, 'policy_clauses', { id: 'pc-1', household_id: a.household, case_id: a.case, document_id: a.document });
  await insert(pool, 'policy_clauses', { id: 'pc-2', household_id: a.household, case_id: a.case, document_id: a.document, page: 2 });
  proves('policy_clauses_scope_insert');
  await rejects(pool.query("UPDATE policy_clauses SET text = 'changed' WHERE id = 'pc-1'"), 'policy clauses are immutable; erasure deletes them');
  assert.equal((await pool.query("UPDATE policy_clauses SET text = 'x' WHERE false")).rowCount, 0, 'row-level: no row, no fire');
  proves('policy_clauses_immutable');

  const answerScope = 'policy answer must match its case and household';
  await rejects(insert(pool, 'policy_answers', { id: 'pa-wrong', household_id: b.household, case_id: a.case, requested_by_adult_id: b.adult }), answerScope);
  await insert(pool, 'policy_answers', { id: 'pa-1', household_id: a.household, case_id: a.case, requested_by_adult_id: a.adult, document_ids_json: JSON.stringify([a.document]) });
  await insert(pool, 'policy_answers', { id: 'pa-other', household_id: a.household, case_id: a.case, requested_by_adult_id: a.adult, document_ids_json: '["some-other-document"]' });
  proves('policy_answers_scope_insert');
  await rejects(pool.query("UPDATE policy_answers SET question = 'changed' WHERE id = 'pa-1'"), 'policy answers are immutable; erasure deletes them');
  proves('policy_answers_immutable');

  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['quarantined', a.document]);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM policy_clauses')).n, 2, 'quarantine is not erasure');
  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['deletion_requested', a.document]);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM policy_clauses')).n, 0);
  assert.deepEqual((await pool.query('SELECT id FROM policy_answers ORDER BY id')).rows.map(row => row.id), ['pa-other'], 'only answers citing the document go');
  proves('policy_evidence_erase_on_document_erasure');
});

test('policy profiles: scope on insert, a guarded update path, and erasure with the document (043)', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const version = (await one(pool, 'SELECT source_version FROM document_uploads WHERE id = $1', [a.document])).source_version;
  const base = { household_id: a.household, case_id: a.case, document_id: a.document, source_version: version, uin: 'ABCHLIP12345V012021', uin_state: 'extracted_unverified' };
  await rejects(insert(pool, 'policy_profiles', { ...base, id: 'pp-foreign', household_id: b.household }), 'policy profile must match an active document of its case and household');
  await rejects(insert(pool, 'policy_profiles', { ...base, id: 'pp-version', source_version: 'other-version' }), 'policy profile must match an active document of its case and household');
  await rejects(insert(pool, 'policy_profiles', { ...base, id: 'pp-confirmer', uin_state: 'reported', confirmation_source: 'user_statement', confirmed_at: '2026-01-01T00:00:00.000Z', confirmed_by_adult_id: b.adult }), 'policy profile confirmer must be an active adult of the household');
  await insert(pool, 'policy_profiles', { ...base, id: 'pp-1' });
  proves('policy_profiles_scope_insert');

  await rejects(pool.query("UPDATE policy_profiles SET uin = 'ABCHLIP99999V099999' WHERE id = 'pp-1'"), 'policy profile version must increase by one');
  await rejects(pool.query("UPDATE policy_profiles SET household_id = $1, version = 2 WHERE id = 'pp-1'", [b.household]), 'policy profile identity is immutable');
  await pool.query("UPDATE policy_profiles SET uin = 'ABCHLIP99999V099999', version = 2 WHERE id = 'pp-1'");
  await pool.query("UPDATE policy_profiles SET uin_state = 'reported', confirmation_source = 'user_statement', confirmed_at = '2026-01-01T00:00:00.000Z', confirmed_by_adult_id = $1, version = 3 WHERE id = 'pp-1'", [a.adult]);
  await rejects(pool.query("UPDATE policy_profiles SET uin_state = 'extracted_unverified', version = 4 WHERE id = 'pp-1'"), 'a reported policy profile field cannot return to an unconfirmed state');
  await rejects(pool.query("UPDATE policy_profiles SET policy_name_enc = 'enc2.k1.a.b.c', policy_name_state = 'reported', confirmed_at = NULL, version = 4 WHERE id = 'pp-1'"), 'a policy or insurer name needs a confirmation');
  proves('policy_profiles_update_guard');

  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['quarantined', a.document]);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM policy_profiles')).n, 1, 'quarantine is not erasure');
  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['deletion_requested', a.document]);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM policy_profiles')).n, 0);
  proves('policy_profiles_erase_on_document_erasure');
});

test('profile answers stay scoped to their case and household; document blobs erase with their document (E1)', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const scope = 'profile answer must match its case and household';
  await rejects(insert(pool, 'profile_answers', { id: 'pr-foreign', household_id: b.household, case_id: a.case, adult_user_id: b.adult }), scope);
  await insert(pool, 'profile_answers', { id: 'pr-1', household_id: a.household, case_id: a.case, adult_user_id: a.adult });
  await assert.rejects(insert(pool, 'profile_answers', { id: 'pr-dup', household_id: a.household, case_id: a.case, adult_user_id: a.adult }), /duplicate key/);
  await assert.rejects(insert(pool, 'profile_answers', { id: 'pr-bad-key', household_id: a.household, case_id: a.case, adult_user_id: a.adult, field_key: 'diagnosis' }), /violates check constraint/);
  await assert.rejects(insert(pool, 'profile_answers', { id: 'pr-bad-source', household_id: a.household, case_id: a.case, adult_user_id: a.adult, field_key: 'state', source: 'model' }), /violates check constraint/);
  proves('profile_answers_scope_insert');

  await insert(pool, 'document_blobs', { document_id: a.document, household_id: a.household });
  await insert(pool, 'document_blobs', { document_id: 'document-elsewhere', storage_key: 'b'.repeat(64), household_id: a.household });
  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['quarantined', a.document]);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM document_blobs')).n, 2, 'quarantine is not erasure');
  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['deletion_requested', a.document]);
  assert.deepEqual((await pool.query('SELECT document_id FROM document_blobs')).rows.map(row => row.document_id), ['document-elsewhere'], 'only the blob of the erased document goes');
  proves('document_blobs_erase_on_document_erasure');
});

test('person records stay scoped to their member and household', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const scope = 'person record must match its member and household';
  await rejects(insert(pool, 'person_records', { id: 'prec-foreign', household_id: b.household, subject_member_id: a.member }), scope);
  await insert(pool, 'person_records', { id: 'prec-1', household_id: a.household, subject_member_id: a.member });
  await insert(pool, 'person_records', { id: 'prec-household', household_id: a.household, slot: 'other' });
  await assert.rejects(insert(pool, 'person_records', { id: 'prec-dup', household_id: a.household, subject_member_id: a.member }), /duplicate key/);
  await assert.rejects(insert(pool, 'person_records', { id: 'prec-bad-type', household_id: a.household, record_type: 'diagnosis' }), /violates check constraint/);
  await assert.rejects(insert(pool, 'person_records', { id: 'prec-plain', household_id: a.household, slot: 'plain', payload_ciphertext: '{"note":"readable"}' }), /violates check constraint/);
  proves('person_records_scope_insert');
  await rejects(pool.query('UPDATE person_records SET household_id = $1 WHERE id = $2', [b.household, 'prec-1']), scope);
  await rejects(pool.query('UPDATE person_records SET subject_member_id = $1 WHERE id = $2', [b.member, 'prec-1']), scope);
  assert.equal((await pool.query("UPDATE person_records SET completeness = 'complete' WHERE id = 'prec-1'")).rowCount, 1, 'unrelated columns do not fire it');
  proves('person_records_scope_update');
});

test('holdings and memory triggers (migrations 048-052)', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const ok = 'enc2.k1.AAAA.BBBB.CCCC';
  await rejects(insert(pool, 'policy_holdings', { id: 'h-foreign', household_id: b.household, document_id: a.document }), 'policy holding must match an active document of its household');
  await rejects(insert(pool, 'policy_holdings', { id: 'h-policy', household_id: b.household, document_id: b.document, policy_id: a.policy }), 'policy holding must match a policy of its household');
  await insert(pool, 'policy_holdings', { id: 'h-a', household_id: a.household, document_id: a.document, policy_id: a.policy });
  await insert(pool, 'policy_holdings', { id: 'h-b', household_id: b.household, document_id: b.document });
  proves('policy_holdings_scope_insert');
  await rejects(pool.query('UPDATE policy_holdings SET policy_id = $1 WHERE id = $2', [b.policy, 'h-a']), 'policy holding must match a policy of its household');
  proves('policy_holdings_scope_update');
  const fact = { household_id: a.household, holding_id: 'h-a', consent_grant_id: a.consent, source_document_id: a.document, source_page_id: a.page };
  await rejects(insert(pool, 'household_memory_facts', { ...fact, id: 'f-grant', consent_grant_id: b.consent }), 'memory fact must use a consent grant of its household');
  await rejects(insert(pool, 'household_memory_facts', { ...fact, id: 'f-holding', holding_id: 'h-b' }), 'memory fact must match a holding of its household');
  await rejects(insert(pool, 'household_memory_facts', { ...fact, id: 'f-sup', supersedes_id: 'nope' }), 'a superseded memory fact must belong to the same household and key');
  await insert(pool, 'household_memory_facts', { ...fact, id: 'f-1', value_enc: ok });
  await insert(pool, 'household_memory_facts', { ...fact, id: 'f-2', source_tier: 'user_declaration', status: 'user_confirmed', declared_by_adult_id: a.adult, capture_method: 'typed', source_page_id: null, value_enc: ok });
  proves('household_memory_facts_scope_insert');
  await rejects(pool.query(`UPDATE household_memory_facts SET status = 'conflicting' WHERE id = 'f-1'`), 'memory facts are immutable; only superseded_at may be stamped once; erasure deletes them');
  assert.equal((await pool.query(`UPDATE household_memory_facts SET superseded_at = '2026-01-01T00:00:00.000Z' WHERE id = 'f-1'`)).rowCount, 1);
  await rejects(pool.query(`UPDATE household_memory_facts SET superseded_at = '2026-02-01T00:00:00.000Z' WHERE id = 'f-1'`), 'memory facts are immutable; only superseded_at may be stamped once; erasure deletes them');
  proves('household_memory_facts_immutable');
  await rejects(insert(pool, 'memory_conflicts', { id: 'c-foreign', household_id: b.household, holding_id: 'h-a', candidate_fact_ids: ['f-1', 'f-2'] }), 'memory conflict must match a holding of its household');
  await rejects(insert(pool, 'memory_conflicts', { id: 'c-cand', household_id: a.household, holding_id: 'h-a', candidate_fact_ids: ['f-1', 'nope'] }), 'memory conflict candidates must be facts of its household and key');
  await insert(pool, 'memory_conflicts', { id: 'c-1', household_id: a.household, holding_id: 'h-a', candidate_fact_ids: ['f-1', 'f-2'] });
  proves('memory_conflicts_scope_insert');
  await rejects(pool.query(`UPDATE memory_conflicts SET resolution = 'user_chose', resolving_fact_id = 'f-2', resolved_by = 'user', resolved_by_adult_id = $1, resolved_at = '2026-01-01T00:00:00.000Z' WHERE id = 'c-1'`, [a.adult]), 'a resolving fact must be a conflict-resolution declaration of its household and key');
  proves('memory_conflicts_scope_update');
  assert.equal((await pool.query(`UPDATE memory_conflicts SET resolution = 'dismissed', resolved_by = 'rule', resolved_at = '2026-01-01T00:00:00.000Z' WHERE id = 'c-1'`)).rowCount, 1);
  await rejects(pool.query(`UPDATE memory_conflicts SET fact_key = 'deductible' WHERE id = 'c-1'`), 'a memory conflict can only be resolved once; its candidates and slot are immutable');
  proves('memory_conflicts_guard_update');
  await rejects(insert(pool, 'member_declarations', { id: 'd-foreign', household_id: b.household, member_id: a.member, consent_grant_id: b.consent, declared_by_adult_id: b.adult, label_enc: ok }), 'declaration must match a member of its household');
  await insert(pool, 'member_declarations', { id: 'd-1', household_id: a.household, member_id: a.member, consent_grant_id: a.consent, declared_by_adult_id: a.adult, label_enc: ok });
  proves('member_declarations_scope_insert');
  await rejects(pool.query('UPDATE member_declarations SET member_id = $1 WHERE id = $2', [b.member, 'd-1']), 'declaration must match a member of its household');
  proves('member_declarations_scope_update');
  // holding_members (migration 076): no insert() fixture default, so a plain INSERT carries the document-row columns.
  const holdingMemberRow = (id, household, grant) => pool.query(`INSERT INTO holding_members (id, household_id, holding_id, source, document_id, consent_grant_id, row_key, printed_name_enc, page, state, created_at, updated_at)
    VALUES ($1, $2, 'h-a', 'document', $3, $4, $1, $5, 1, 'read', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`, [id, household, a.document, grant, ok]);
  await rejects(holdingMemberRow('hm-foreign', b.household, b.consent), 'holding member must match a holding of its household');
  await holdingMemberRow('hm-1', a.household, a.consent);
  proves('holding_members_scope_insert');
  await rejects(pool.query('UPDATE holding_members SET consent_grant_id = $1 WHERE id = $2', [b.consent, 'hm-1']), 'holding member must use a consent grant of its household');
  proves('holding_members_scope_update');
  await rejects(insert(pool, 'premium_payments', { id: 'p-foreign', household_id: b.household, holding_id: 'h-a', consent_grant_id: b.consent }), 'premium payment must match a holding of its household');
  await insert(pool, 'premium_payments', { id: 'p-1', household_id: a.household, holding_id: 'h-a', consent_grant_id: a.consent });
  proves('premium_payments_scope_insert');
  await rejects(pool.query('UPDATE premium_payments SET consent_grant_id = $1 WHERE id = $2', [b.consent, 'p-1']), 'premium payment must use a consent grant of its household');
  proves('premium_payments_scope_update');
  await rejects(insert(pool, 'premium_dues', { id: 'du-foreign', household_id: b.household, holding_id: 'h-a', consent_grant_id: b.consent }), 'premium due must match a holding of its household');
  await insert(pool, 'premium_dues', { id: 'du-1', household_id: a.household, holding_id: 'h-a', consent_grant_id: a.consent });
  proves('premium_dues_scope_insert');
  await insert(pool, 'premium_payments', { id: 'p-b', household_id: b.household, holding_id: 'h-b', consent_grant_id: b.consent });
  await rejects(pool.query(`UPDATE premium_dues SET state = 'paid', paid_payment_id = 'p-b' WHERE id = 'du-1'`), 'premium due must be settled by a payment of its household and holding');
  proves('premium_dues_scope_update');
  // Holding documents (migration 065): a link joins another active document of the same household to a holding.
  const wording = id => insert(pool, 'document_uploads', { id, household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.consent });
  await wording('d-wording');
  await wording('d-wording-2');
  const link = extra => insert(pool, 'holding_documents', { id: 'hd-x', household_id: a.household, holding_id: 'h-a', document_id: 'd-wording', kind: 'wording', created_at: '2026-01-01T00:00:00.000Z', ...extra });
  await rejects(link({ household_id: b.household }), 'holding document must link another document to a holding of its household');
  await rejects(link({ holding_id: 'h-b' }), 'holding document must link another document to a holding of its household');
  await rejects(link({ document_id: a.document }), 'holding document must link another document to a holding of its household');
  await rejects(link({ document_id: b.document }), 'holding document must match an active document of its household');
  await rejects(link({ document_id: 'd-missing' }), 'holding document must match an active document of its household');
  await link({ id: 'hd-1' });
  await link({ id: 'hd-2', document_id: 'd-wording-2', kind: 'endorsement' });
  proves('holding_documents_scope_insert');
  // Withdrawing or erasing a linked document removes its link and leaves the other link and the holding.
  await pool.query(`UPDATE document_uploads SET lifecycle_state = 'deletion_requested' WHERE id = 'd-wording'`);
  assert.deepEqual((await pool.query('SELECT id FROM holding_documents WHERE holding_id = $1 ORDER BY id', ['h-a'])).rows.map(row => row.id), ['hd-2']);
  assert.equal(Number((await pool.query(`SELECT count(*) AS c FROM policy_holdings WHERE id = 'h-a'`)).rows[0].c), 1);
  proves('holding_documents_erase_on_document_erasure');
  // FSS handoff state (migration 068): a row names a holding of its own household.
  const handoff = extra => insert(pool, 'fss_handoffs', { id: 'fh-x', household_id: a.household, holding_id: 'h-a', request_id: 'req-trigger-0001', state: 'queued', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', ...extra });
  await rejects(handoff({ household_id: b.household }), 'fss row must name a holding of its household');
  await rejects(handoff({ holding_id: 'h-b' }), 'fss row must name a holding of its household');
  await handoff({ id: 'fh-1' });
  proves('fss_handoffs_scope_insert');
  const fssLink = extra => insert(pool, 'holding_fss_links', { holding_id: 'h-a', household_id: a.household, fss_product_id: 'p-1', matched_by: 'alias', confidence: 'low', matched_at: '2026-01-01T00:00:00.000Z', ...extra });
  await rejects(fssLink({ household_id: b.household }), 'fss row must name a holding of its household');
  await fssLink();
  proves('holding_fss_links_scope_insert');
  // Policy digests (migration 074): the holding and the model grant belong to the row's household.
  const digest = (household, holding, grant) => pool.query(`INSERT INTO policy_digests (id, household_id, holding_id, status, source_fingerprint, fss_version_id, pack_signature, own_document_ids, own_consent_grant_ids, model_consent_grant_id, prompt_version, model_id, sections_built, built_at, updated_at)
    VALUES ('pd-x', $1, $2, 'failed', $4, 'v-1', $4, '{}', '{}', $3, 'policy-digest-v1', 'model-x', '{}', 'now', 'now')`, [household, holding, grant, hex('a')]);
  await rejects(digest(b.household, 'h-a', null), 'policy digest must match a holding of its household');
  await rejects(digest(a.household, 'h-b', null), 'policy digest must match a holding of its household');
  await rejects(digest(a.household, 'h-a', b.consent), 'policy digest must use a consent grant of its household');
  await digest(a.household, 'h-a', a.consent);
  proves('policy_digests_scope_insert');
  const digestUpdate = (column, value) => pool.query(`UPDATE policy_digests SET ${column} = $1 WHERE id = 'pd-x'`, [value]);
  await rejects(digestUpdate('household_id', b.household), 'policy digest must match a holding of its household');
  await rejects(digestUpdate('holding_id', 'h-b'), 'policy digest must match a holding of its household');
  await rejects(digestUpdate('model_consent_grant_id', b.consent), 'policy digest must use a consent grant of its household');
  await digestUpdate('model_consent_grant_id', a.consent);
  proves('policy_digests_scope_update');
  // Document erasure removes the holding and everything hanging on it.
  await pool.query(`UPDATE document_uploads SET lifecycle_state = 'deletion_requested' WHERE id = $1`, [a.document]);
  for (const table of ['policy_holdings', 'household_memory_facts', 'memory_conflicts', 'premium_payments', 'premium_dues', 'fss_handoffs', 'holding_fss_links']) {
    assert.equal(Number((await pool.query(`SELECT count(*) AS c FROM ${table} WHERE household_id = $1`, [a.household])).rows[0].c), 0, table);
  }
  proves('policy_holdings_erase_on_document_erasure');
});

test('memory chunks and chat stay scoped to their household (migrations 053-054)', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  await insert(pool, 'policy_holdings', { id: 'h-a', household_id: a.household, document_id: a.document });
  await insert(pool, 'policy_holdings', { id: 'h-b', household_id: b.household, document_id: b.document });
  const chunk = { household_id: a.household, holding_id: 'h-a', consent_grant_id: a.consent, source_document_id: a.document };
  await rejects(insert(pool, 'memory_chunks', { ...chunk, id: 'c-grant', consent_grant_id: b.consent }), 'memory chunk must use a consent grant of its household');
  await rejects(insert(pool, 'memory_chunks', { ...chunk, id: 'c-holding', holding_id: 'h-b' }), 'memory chunk must match a holding of its household');
  await rejects(insert(pool, 'memory_chunks', { ...chunk, id: 'c-doc', source_document_id: b.document }), 'memory chunk must match an active document of its household');
  await assert.rejects(insert(pool, 'memory_chunks', { ...chunk, id: 'c-plain', chunk_text_enc: 'plain text' }), /violates check constraint/);
  await assert.rejects(insert(pool, 'memory_chunks', { ...chunk, id: 'c-scope', scope: 'insurer_doc' }), /violates check constraint/);
  await assert.rejects(insert(pool, 'memory_chunks', { ...chunk, id: 'c-dim', embedding: '[1,0,0]' }), /expected 1024 dimensions/);
  await insert(pool, 'memory_chunks', { ...chunk, id: 'c-1' });
  await assert.rejects(insert(pool, 'memory_chunks', { ...chunk, id: 'c-dup', source_ref: 'ref-c-1' }), /duplicate key/);
  proves('memory_chunks_scope_insert');
  await rejects(pool.query("UPDATE memory_chunks SET token_count = 5 WHERE id = 'c-1'"), 'memory chunks are replaced, never edited; erasure deletes them');
  proves('memory_chunks_immutable');

  await rejects(insert(pool, 'chat_threads', { id: 't-foreign', household_id: b.household, holding_id: 'h-a', created_by_adult_id: b.adult }), 'chat thread must match a holding of its household');
  await rejects(insert(pool, 'chat_threads', { id: 't-adult', household_id: a.household, created_by_adult_id: b.adult }), 'chat thread creator must be an active adult of the household');
  await insert(pool, 'chat_threads', { id: 't-a', household_id: a.household, holding_id: 'h-a', created_by_adult_id: a.adult });
  proves('chat_threads_scope_insert');
  await rejects(insert(pool, 'chat_turns', { id: 'u-foreign', household_id: b.household, thread_id: 't-a' }), 'chat turn must match a thread of its household');
  await assert.rejects(insert(pool, 'chat_turns', { id: 'u-plain', household_id: a.household, thread_id: 't-a', content_enc: 'plain' }), /violates check constraint/);
  await assert.rejects(insert(pool, 'chat_turns', { id: 'u-audio', household_id: a.household, thread_id: 't-a', audio_document_id: a.document }), /chat_turns_voice_check/);
  await assert.rejects(insert(pool, 'chat_turns', { id: 'u-voice-assistant', household_id: a.household, thread_id: 't-a', role: 'assistant', input_kind: 'voice' }), /chat_turns_voice_check/);
  await assert.rejects(insert(pool, 'chat_turns', { id: 'u-user-meta', household_id: a.household, thread_id: 't-a', provider: 'anthropic' }), /chat_turns_assistant_check/);
  await rejects(insert(pool, 'chat_turns', { id: 'u-audio-foreign', household_id: a.household, thread_id: 't-a', input_kind: 'voice', transcript_enc: 'enc2.k1.AAAA.BBBB.CCCC', audio_document_id: b.document }), 'chat turn audio must be an active document of its household');
  await insert(pool, 'chat_turns', { id: 'u-1', household_id: a.household, thread_id: 't-a', input_kind: 'voice', transcript_enc: 'enc2.k1.AAAA.BBBB.CCCC', audio_document_id: a.document });
  await insert(pool, 'chat_turns', { id: 'u-2', household_id: a.household, thread_id: 't-a', turn_index: 1, role: 'assistant', intent: 'coverage_question', answer_source: 'deterministic' });
  await assert.rejects(insert(pool, 'chat_turns', { id: 'u-dup', household_id: a.household, thread_id: 't-a', turn_index: 1, role: 'assistant' }), /duplicate key/);
  proves('chat_turns_scope_insert');
  await rejects(pool.query("UPDATE chat_turns SET intent = 'general' WHERE id = 'u-2'"), 'chat turns and retrieval traces are append-only; erasure deletes them');
  await rejects(pool.query("UPDATE chat_turns SET audio_document_id = NULL, content_enc = 'enc2.k1.AAAA.BBBB.DDDD' WHERE id = 'u-1'"), 'chat turns and retrieval traces are append-only; erasure deletes them');
  // The one allowed change: the audio reference clears when its document is erased.
  assert.equal((await pool.query("UPDATE chat_turns SET audio_document_id = NULL WHERE id = 'u-1'")).rowCount, 1);
  proves('chat_turns_append_only');
  // S5a (migration 080): the outcome belongs to an assistant turn, a decline needs its closed detail, and the columns are covered by the append-only rule.
  await assert.rejects(insert(pool, 'chat_turns', { id: 'u-user-outcome', household_id: a.household, thread_id: 't-a', turn_index: 5, verdict: 'covered' }), /chat_turns_outcome_check/);
  await assert.rejects(insert(pool, 'chat_turns', { id: 'u-decline-bare', household_id: a.household, thread_id: 't-a', turn_index: 6, role: 'assistant', verdict: 'unknown', fallback_kind: 'decline', fallback_detail: null }), /chat_turns_outcome_check/);
  await assert.rejects(insert(pool, 'chat_turns', { id: 'u-none-detail', household_id: a.household, thread_id: 't-a', turn_index: 6, role: 'assistant', verdict: 'unknown', fallback_kind: 'none', fallback_detail: 'keys' }), /chat_turns_outcome_check/);
  await rejects(pool.query("UPDATE chat_turns SET verdict = 'covered' WHERE id = 'u-2'"), 'chat turns and retrieval traces are append-only; erasure deletes them');
  // S5b (migration 081): feedback belongs to an assistant turn of its household, from an active owner, and its identity never moves.
  const feedback = (turn, household, adult, extra = 'up', reasons = '{}') => pool.query(
    'INSERT INTO chat_turn_feedback (turn_id, household_id, adult_id, value, reasons, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::text[], $6, $6)', [turn, household, adult, extra, reasons, at]);
  await insert(pool, 'chat_turns', { id: 'u-3', household_id: a.household, thread_id: 't-a', turn_index: 2, role: 'assistant', intent: 'coverage_question', answer_source: 'deterministic' });
  const member = await addAdult(pool, a.household, 'fb-member', { role: 'member' });
  await rejects(feedback('u-2', b.household, b.adult), 'chat feedback must match an assistant turn of its household');
  await rejects(feedback('u-1', a.household, a.adult), 'chat feedback must match an assistant turn of its household');
  await rejects(feedback('u-2', a.household, member), 'chat feedback must come from an active owner of the household');
  await assert.rejects(feedback('u-2', a.household, a.adult, 'up', '{wrong_answer}'), /chat_turn_feedback_check|violates check constraint/);
  await feedback('u-2', a.household, a.adult, 'down', '{not_clear,wrong_answer}');
  await rejects(pool.query("UPDATE chat_turn_feedback SET turn_id = 'u-3' WHERE turn_id = 'u-2'"), 'chat feedback identity is fixed');
  await rejects(pool.query("UPDATE chat_turn_feedback SET adult_id = $1 WHERE turn_id = 'u-2'", [member]), 'chat feedback must come from an active owner of the household');
  assert.equal((await pool.query("UPDATE chat_turn_feedback SET value = 'up', reasons = '{}', updated_at = $1 WHERE turn_id = 'u-2'", [later])).rowCount, 1);
  proves('chat_turn_feedback_scope_insert', 'chat_turn_feedback_scope_update');
  // S5c (migration 082): the NPS prompt state belongs to an active owner; its identity is fixed and a closed outcome is final.
  const prompt = (adult, household) => pool.query(`INSERT INTO chat_nps_prompts (adult_id, household_id, answered_count, created_at, updated_at) VALUES ($1, $2, 1, $3, $3)`, [adult, household, at]);
  await rejects(prompt(member, a.household), 'chat nps prompt must belong to an active owner of the household');
  await rejects(prompt(a.adult, b.household), 'chat nps prompt must belong to an active owner of the household');
  await prompt(a.adult, a.household);
  await rejects(pool.query('UPDATE chat_nps_prompts SET household_id = $1 WHERE adult_id = $2', [b.household, a.adult]), 'chat nps prompt must belong to an active owner of the household');
  await rejects(pool.query('UPDATE chat_nps_prompts SET created_at = $1 WHERE adult_id = $2', [later, a.adult]), 'chat nps prompt identity is fixed');
  await assert.rejects(pool.query("UPDATE chat_nps_prompts SET closed_how = 'answered' WHERE adult_id = $1", [a.adult]), /chat_nps_prompts_check|violates check constraint/);
  assert.equal((await pool.query('UPDATE chat_nps_prompts SET answered_count = 3, shown_at = $1, updated_at = $1 WHERE adult_id = $2', [at, a.adult])).rowCount, 1);
  assert.equal((await pool.query("UPDATE chat_nps_prompts SET closed_how = 'answered', closed_at = $1 WHERE adult_id = $2", [later, a.adult])).rowCount, 1);
  await rejects(pool.query("UPDATE chat_nps_prompts SET closed_how = 'dismissed' WHERE adult_id = $1", [a.adult]), 'chat nps prompt outcome is final');
  proves('chat_nps_prompts_scope_insert', 'chat_nps_prompts_scope_update');
  await rejects(insert(pool, 'retrieval_traces', { id: 'r-foreign', household_id: b.household, thread_id: 't-a', turn_id: 'u-2' }), 'retrieval trace must match a turn of its household and thread');
  await insert(pool, 'retrieval_traces', { id: 'r-1', household_id: a.household, thread_id: 't-a', turn_id: 'u-2', fact_ids: ['mfact-1'] });
  await assert.rejects(insert(pool, 'retrieval_traces', { id: 'r-bad', household_id: a.household, thread_id: 't-a', turn_id: 'u-2', mode: 'guess' }), /violates check constraint/);
  proves('retrieval_traces_scope_insert');
  await rejects(pool.query("UPDATE retrieval_traces SET mode = 'vector' WHERE id = 'r-1'"), 'chat turns and retrieval traces are append-only; erasure deletes them');
  proves('retrieval_traces_append_only');
});

test('provider calls name an existing household and are append-only', postgresTestOptions(), async t => {
  const { pool, a } = await worlds(t);
  const row = { id: 'call-1', purpose: 'chat_answer', provider: 'anthropic', model: 'claude-sonnet-5-5', redaction_report_json: '{}', status: 'ok' };
  await rejects(insert(pool, 'provider_calls', { ...row, id: 'call-bad', household_id: 'no-such-household' }), 'provider call must name an existing household');
  await insert(pool, 'provider_calls', { ...row, household_id: a.household });
  await insert(pool, 'provider_calls', { ...row, id: 'call-system', household_id: null });
  await assert.rejects(insert(pool, 'provider_calls', { ...row, id: 'call-hash', household_id: a.household, payload_sha256: 'not-a-digest' }), /violates check constraint/);
  // N9, N10: turn_id is an opaque id (migration 095): NULL or a short id of the chat API shape, never free text.
  await assert.rejects(insert(pool, 'provider_calls', { ...row, id: 'call-turn-bad', household_id: a.household, turn_id: 'bad id' }), /violates check constraint/);
  await insert(pool, 'provider_calls', { ...row, id: 'call-turn-null', household_id: a.household, turn_id: null });
  await insert(pool, 'provider_calls', { ...row, id: 'call-turn-ok', household_id: a.household, turn_id: 'turn-1' });
  proves('provider_calls_scope_insert');
  await rejects(pool.query("UPDATE provider_calls SET status = 'other' WHERE id = 'call-1'"), 'provider calls are append-only; household erasure deletes them');
  proves('provider_calls_append_only');
});

test('catalogue reviews need an active grant, stay immutable and erase with their document', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const scope = 'catalogue review must match an active document, case, household and active reviewer grant';
  // The grant trigger: a household confirmer must hold a role in that household.
  await insert(pool, 'adult_users', { id: 'adult-outsider' });
  await rejects(insert(pool, 'catalogue_reviewer_grants', { id: 'grant-outsider', household_id: a.household, adult_user_id: 'adult-outsider' }), 'a household confirmer must hold a role in the household');
  await insert(pool, 'catalogue_reviewer_grants', { id: 'grant-independent', household_id: a.household, adult_user_id: 'adult-outsider', kind: 'independent_reviewer', granted_by: 'operator:test', expires_at: later, case_id: a.case });
  await rejects(insert(pool, 'catalogue_reviewer_grants', { id: 'grant-bad-independent', household_id: a.household, adult_user_id: 'adult-outsider2', kind: 'independent_reviewer', granted_by: 'operator:test' }), 'an independent reviewer grant needs an expiry and a case of the household');
  proves('catalogue_reviewer_grants_independent_insert');
  await rejects(pool.query("UPDATE catalogue_reviewer_grants SET expires_at = NULL WHERE id = 'grant-independent'"), 'an independent reviewer grant needs an expiry and a case of the household');
  proves('catalogue_reviewer_grants_independent_update');
  await insert(pool, 'catalogue_reviewer_grants', { id: 'grant-a', household_id: a.household, adult_user_id: a.adult });
  proves('catalogue_reviewer_grants_scope_insert');

  await rejects(insert(pool, 'catalogue_reviews', { id: 'cr-foreign', household_id: b.household, case_id: b.case, document_id: a.document }), scope);
  await rejects(insert(pool, 'catalogue_reviews', { id: 'cr-wrong-authority', document_id: a.document, authority: 'independent' }), scope);
  await pool.query("UPDATE catalogue_reviewer_grants SET status = 'revoked' WHERE id = 'grant-a'");
  await rejects(insert(pool, 'catalogue_reviews', { id: 'cr-revoked', document_id: a.document }), scope);
  await pool.query("UPDATE catalogue_reviewer_grants SET status = 'active' WHERE id = 'grant-a'");
  await insert(pool, 'catalogue_reviews', { id: 'cr-1', document_id: a.document });
  proves('catalogue_reviews_scope_insert');
  await rejects(pool.query("UPDATE catalogue_reviews SET decision = 'rejected' WHERE id = 'cr-1'"), 'catalogue reviews are immutable; erasure deletes them');
  assert.equal((await pool.query("UPDATE catalogue_reviews SET decision = 'rejected' WHERE false")).rowCount, 0, 'row-level: no row, no fire');
  proves('catalogue_reviews_immutable');

  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['quarantined', a.document]);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM catalogue_reviews')).n, 1, 'quarantine is not erasure');
  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['deletion_requested', a.document]);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM catalogue_reviews')).n, 0);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM catalogue_reviewer_grants')).n, 2, 'grants are not content and survive');
  proves('catalogue_reviews_erase_on_document_erasure');
});

test('curated source archives and submissions are immutable, never deleted, and a checker differs from the collector', postgresTestOptions(), async t => {
  const { pool, a } = await worlds(t);
  await addAdult(pool, a.household, 'checker');
  const sha = 'a'.repeat(64);
  await insert(pool, 'curated_source_archives', { sha256: sha, byte_size: 3 });
  await assert.rejects(insert(pool, 'curated_source_archives', { sha256: 'b'.repeat(64), byte_size: 9 }), /violates check constraint/);
  await rejects(pool.query('UPDATE curated_source_archives SET byte_size = 3'), 'curated source archives are immutable');
  await rejects(pool.query('DELETE FROM curated_source_archives'), 'curated source archives are never deleted');
  assert.equal((await pool.query('UPDATE curated_source_archives SET byte_size = 3 WHERE false')).rowCount, 0, 'row-level: no row, no fire');
  proves('curated_source_archives_immutable', 'curated_source_archives_no_delete');

  await insert(pool, 'curated_product_submissions', { id: 'cps-1' });
  await assert.rejects(insert(pool, 'curated_product_submissions', { id: 'cps-self', wording_version: 'v2', state: 'checked', checked_by: 'adult-a', checked_at: at }), /violates check constraint/);
  await assert.rejects(insert(pool, 'curated_product_submissions', { id: 'cps-unchecked', wording_version: 'v3', state: 'published', published_at: at }), /violates check constraint/);
  await rejects(pool.query("UPDATE curated_product_submissions SET wording_version = 'v9'"), 'curated product content is immutable once written; register a new submission instead');
  await pool.query("UPDATE curated_product_submissions SET facts_json = '[{}]', state = 'candidate'");
  await pool.query("UPDATE curated_product_submissions SET state = 'checked', checked_by = 'adult-checker', checked_at = $1", [at]);
  await rejects(pool.query("UPDATE curated_product_submissions SET facts_json = '[]'"), 'curated product content is immutable once written; register a new submission instead');
  await assert.rejects(pool.query("UPDATE curated_product_submissions SET checked_by = 'adult-a'"), /violates check constraint|immutable/);
  await rejects(pool.query("UPDATE curated_product_submissions SET state = 'collected'"), 'illegal curated product state transition');
  proves('curated_product_submissions_state_transition');
  await pool.query("UPDATE curated_product_submissions SET state = 'published', published_at = $1", [at]);
  await assert.rejects(insert(pool, 'curated_product_submissions', { id: 'cps-dup', state: 'published', checked_by: 'adult-checker', checked_at: at, published_at: at }), /curated_product_submissions_one_published_idx/);
  await rejects(pool.query('DELETE FROM curated_product_submissions'), 'curated product submissions are never deleted');
  proves('curated_product_submissions_content_immutable', 'curated_product_submissions_no_delete');
});

test('an active checker grant needs a public key, and signed-action nonces are immutable and never deleted', postgresTestOptions(), async t => {
  const { pool, a } = await worlds(t);
  const key = 'MCowBQYDK2VwAyEA' + 'A'.repeat(44);
  const legacy = await addAdult(pool, a.household, 'legacy-checker');
  const checker = await addAdult(pool, a.household, 'keyed-checker');
  await insert(pool, 'source_curator_grants', { id: 'scg-curator' });
  await rejects(insert(pool, 'source_curator_grants', { id: 'scg-nokey', adult_user_id: legacy, role: 'checker' }), 'an active checker grant needs a public key');
  await insert(pool, 'source_curator_grants', { id: 'scg-revoked', adult_user_id: legacy, role: 'checker', status: 'revoked', revoked_at: at });
  await insert(pool, 'source_curator_grants', { id: 'scg-1', adult_user_id: checker, role: 'checker', public_key: key });
  await rejects(pool.query("UPDATE source_curator_grants SET public_key = NULL WHERE id = 'scg-1'"), 'an active checker grant needs a public key');
  await rejects(pool.query("UPDATE source_curator_grants SET status = 'active', revoked_at = NULL WHERE id = 'scg-revoked'"), 'an active checker grant needs a public key');
  assert.equal((await pool.query("UPDATE source_curator_grants SET status = 'revoked', revoked_at = $1, public_key = NULL WHERE id = 'scg-1'", [at])).rowCount, 1, 'revoking never needs a key');
  await assert.rejects(insert(pool, 'source_curator_grants', { id: 'scg-short', adult_user_id: checker, role: 'curator', public_key: 'short' }), /violates check constraint/);
  proves('source_curator_grants_checker_key_insert', 'source_curator_grants_checker_key_update');

  await insert(pool, 'curated_source_archives', { sha256: 'a'.repeat(64) });
  await insert(pool, 'curated_product_submissions', { id: 'cps-1' });
  await insert(pool, 'curated_action_nonces', { nonce: 'a'.repeat(32) });
  await assert.rejects(insert(pool, 'curated_action_nonces', { nonce: 'a'.repeat(32) }), /duplicate key/);
  await assert.rejects(insert(pool, 'curated_action_nonces', { nonce: 'short' }), /violates check constraint/);
  await rejects(pool.query("UPDATE curated_action_nonces SET action = 'publish'"), 'curated action nonces are immutable');
  await rejects(pool.query('DELETE FROM curated_action_nonces'), 'curated action nonces are never deleted');
  assert.equal((await pool.query("UPDATE curated_action_nonces SET action = 'publish' WHERE false")).rowCount, 0, 'row-level: no row, no fire');
  proves('curated_action_nonces_immutable', 'curated_action_nonces_no_delete');

  await insert(pool, 'curated_product_submissions', { id: 'cps-derived', wording_version: 'v2', page_text_origin: 'derived_from_bytes', text_extractor_version: 'pdf-content-text/v1' });
  await assert.rejects(insert(pool, 'curated_product_submissions', { id: 'cps-bad-origin', wording_version: 'v3', page_text_origin: 'ocr' }), /violates check constraint/);
  await rejects(pool.query("UPDATE curated_product_submissions SET page_text_origin = 'curator_supplied' WHERE id = 'cps-derived'"), 'curated page text origin is immutable once written');
  await rejects(pool.query("UPDATE curated_product_submissions SET text_extractor_version = 'other' WHERE id = 'cps-derived'"), 'curated page text origin is immutable once written');
  await rejects(pool.query("UPDATE curated_product_submissions SET page_text_origin = 'derived_from_bytes' WHERE id = 'cps-1'"), 'curated page text origin is immutable once written');
  assert.equal((await pool.query("UPDATE curated_product_submissions SET facts_json = '[{}]', state = 'candidate' WHERE id = 'cps-derived'")).rowCount, 1, 'other updates still pass');
  proves('curated_product_submissions_text_origin_immutable');
});

test('app events are append only except for redacting the sealed payload', postgresTestOptions(), async t => {
  const { pool } = await useTestDatabase(t);
  await pool.query("INSERT INTO app_events (event_name, expires_at, payload_enc) VALUES ('http_request', now() + interval '1 day', 'enc1.k.a.b.c')");
  await rejects(pool.query("UPDATE app_events SET status = 500"), 'app events are append only');
  await rejects(pool.query('UPDATE app_events SET payload_enc = NULL'), 'app events are append only');
  await rejects(pool.query("UPDATE app_events SET payload_enc = NULL, redacted_at = now(), route = '/x'"), 'app events are append only');
  assert.equal((await pool.query('UPDATE app_events SET status = 500 WHERE false')).rowCount, 0, 'row-level: no row, no fire');
  assert.equal((await pool.query('UPDATE app_events SET payload_enc = NULL, redacted_at = now()')).rowCount, 1);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM app_events WHERE payload_enc IS NULL AND redacted_at IS NOT NULL')).n, 1);
  proves('app_events_guard_update');
});

test('policy facts: scope on insert, immutability with one guarded supersession, fully immutable evidence, and erasure with the document (044)', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  const version = (await one(pool, 'SELECT source_version FROM document_uploads WHERE id = $1', [a.document])).source_version;
  const sealed = 'enc2.k1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA.AAAA';
  const base = { household_id: a.household, case_id: a.case, document_id: a.document, source_version: version };
  const scope = 'policy fact must match an active document of its case and household';
  await rejects(insert(pool, 'policy_facts', { ...base, id: 'pf-foreign', household_id: b.household }), scope);
  await rejects(insert(pool, 'policy_facts', { ...base, id: 'pf-version', source_version: 'other-version' }), scope);
  await rejects(insert(pool, 'policy_facts', { ...base, id: 'pf-confirmer', state: 'reported', origin: 'user_statement', confirmation_source: 'user_statement', confirmed_at: '2026-01-01T00:00:00.000Z', confirmed_by_adult_id: b.adult }), 'policy fact confirmer must be an active adult of the household');
  await insert(pool, 'policy_facts', { ...base, id: 'pf-1', scope_key: 'one' });
  await insert(pool, 'policy_facts', { ...base, id: 'pf-2', scope_key: 'two' });
  await rejects(insert(pool, 'policy_facts', { ...base, id: 'pf-sup', scope_key: 'three', supersedes_fact_id: 'no-such-fact' }), 'a superseded policy fact must belong to the same document');
  proves('policy_facts_scope_insert');

  await rejects(pool.query("UPDATE policy_facts SET value_enum = 'cash' WHERE id = 'pf-1'"), 'policy facts are immutable; only superseded_by_fact_id may be set once; erasure deletes them');
  await rejects(pool.query("UPDATE policy_facts SET superseded_by_fact_id = 'no-such-fact' WHERE id = 'pf-1'"), 'policy facts are immutable; only superseded_by_fact_id may be set once; erasure deletes them');
  assert.equal((await pool.query("UPDATE policy_facts SET value_enum = 'x' WHERE false")).rowCount, 0, 'row-level: no row, no fire');
  await pool.query("UPDATE policy_facts SET superseded_by_fact_id = 'pf-2' WHERE id = 'pf-1'");
  await rejects(pool.query("UPDATE policy_facts SET superseded_by_fact_id = 'pf-1' WHERE id = 'pf-1'"), 'policy facts are immutable; only superseded_by_fact_id may be set once; erasure deletes them');
  proves('policy_facts_immutable');

  const evidence = { ...base, fact_id: 'pf-1', quote_enc: sealed };
  await rejects(insert(pool, 'fact_evidence', { ...evidence, id: 'fe-foreign', household_id: b.household }), 'fact evidence must match the document, case and household of its fact');
  await rejects(insert(pool, 'fact_evidence', { ...evidence, id: 'fe-version', source_version: 'other-version' }), 'fact evidence must match the document, case and household of its fact');
  await insert(pool, 'fact_evidence', { ...evidence, id: 'fe-1' });
  proves('fact_evidence_scope_insert');
  await rejects(pool.query("UPDATE fact_evidence SET role = 'corroborating' WHERE id = 'fe-1'"), 'fact evidence is immutable; erasure deletes it');
  assert.equal((await pool.query("UPDATE fact_evidence SET page = 2 WHERE false")).rowCount, 0, 'row-level: no row, no fire');
  proves('fact_evidence_immutable');

  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['quarantined', a.document]);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM policy_facts')).n, 2, 'quarantine is not erasure');
  await pool.query('UPDATE document_uploads SET lifecycle_state = $1 WHERE id = $2', ['deletion_requested', a.document]);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM policy_facts')).n, 0);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM fact_evidence')).n, 0);
  proves('policy_facts_erase_on_document_erasure');
});

test('sync triggers log every change of a synced table without a value, and the touch trigger never double-bumps (migration 046)', postgresTestOptions(), async t => {
  const { pool } = await useTestDatabase(t);
  const w = await seedWorld(pool, 'sync');
  const log = async () => (await pool.query('SELECT entity, entity_id, op, revision FROM household_changes WHERE household_id = $1 ORDER BY seq', [w.household])).rows;
  // The world's inserts: members, policies, cases and documents all logged by AFTER triggers.
  const seeded = (await log()).map(row => `${row.entity}:${row.op}`);
  for (const entry of ['members:upsert', 'policies:upsert', 'cases:upsert', 'documents:upsert']) assert.ok(seeded.includes(entry), entry);
  await pool.query("UPDATE policies SET updated_at = '2030-01-01T00:00:00.000Z' WHERE id = $1", [w.policy]);
  await pool.query('DELETE FROM source_pages WHERE document_upload_id = $1', [w.document]);
  assert.equal((await log()).filter(row => row.entity === 'policies').length, 2);
  // Tables with a revision column: the touch trigger bumps a writer that did not, and leaves one that did.
  await pool.query(`INSERT INTO device_permissions (id, household_id, adult_user_id, permission, state, surface, decided_at, updated_at)
    VALUES ('perm-sync', $1, $2, 'camera', 'granted', 'settings', '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z')`, [w.household, w.adult]);
  await pool.query("UPDATE device_permissions SET state = 'denied' WHERE id = 'perm-sync'");
  assert.equal((await one(pool, "SELECT revision, updated_at <> '2030-01-01T00:00:00.000Z' AS moved FROM device_permissions WHERE id = 'perm-sync'")).revision, 2);
  assert.equal((await one(pool, "SELECT updated_at <> '2030-01-01T00:00:00.000Z' AS moved FROM device_permissions WHERE id = 'perm-sync'")).moved, true);
  await pool.query("UPDATE device_permissions SET state = 'granted', revision = revision + 1 WHERE id = 'perm-sync'");
  assert.equal((await one(pool, "SELECT revision FROM device_permissions WHERE id = 'perm-sync'")).revision, 3);
  await pool.query("DELETE FROM device_permissions WHERE id = 'perm-sync'");
  const permissions = (await log()).filter(row => row.entity === 'permissions');
  assert.deepEqual(permissions.map(row => [row.op, row.revision]), [['upsert', 1], ['upsert', 2], ['upsert', 3], ['delete', 4]]);
  assert.ok(permissions.every(row => row.entity_id === 'perm-sync'));
  proves(
    'household_members_sync_log', 'policies_sync_log', 'service_cases_sync_log', 'document_uploads_sync_log',
    'device_permissions_sync_log', 'device_permissions_sync_touch',
    // The remaining tables use the same function and helper; sync-log.test.mjs drives them through the application.
    'household_places_sync_log', 'household_places_sync_touch', 'adult_preferences_sync_log', 'adult_preferences_sync_touch',
    'onboarding_progress_sync_log', 'onboarding_progress_sync_touch', 'tool_scenarios_sync_log', 'tool_scenarios_sync_touch',
  );
});

test('payment order status rank follows the status, never decreases and cannot be set by the writer', postgresTestOptions(), async t => {
  const { pool, a } = await worlds(t);
  const rank = async () => (await one(pool, "SELECT status_rank FROM policy_slot_payments WHERE id = 'sp-rank'")).status_rank;
  // Rank is derived by the BEFORE triggers so an older writer that sets only the status keeps working.
  await pool.query(`INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, amount_paise, currency, status, created_at)
    VALUES ('sp-rank', $1, $2, 'razorpay', 'order_TESTrank01', 19900, 'INR', 'created', '2030-01-01T00:00:00.000Z')`, [a.household, a.adult]);
  assert.equal(await rank(), 0);
  await pool.query(`UPDATE policy_slot_payments SET status = 'paid', payment_id = 'pay_TESTrank01', paid_at = '2030-01-01T00:01:00.000Z' WHERE id = 'sp-rank'`);
  assert.equal(await rank(), 1);
  await assert.rejects(pool.query("UPDATE policy_slot_payments SET status = 'failed' WHERE id = 'sp-rank'"), error => {
    assert.equal(error.code, '23514');
    assert.match(error.message, /status rank cannot decrease/);
    return true;
  });
  await pool.query("UPDATE policy_slot_payments SET status_rank = 9 WHERE id = 'sp-rank'");
  assert.equal(await rank(), 1, 'a direct write of the rank is overwritten by the trigger');
  proves('policy_slot_payments_rank_insert', 'policy_slot_payments_rank_update');
});

test('payment events accept only the allowed event types (payment, refund and dispute names); an unknown type is refused (S12)', postgresTestOptions(), async t => {
  const { pool } = await worlds(t);
  const body = label => createHash('sha256').update(`payment-event-fixture-${label}`).digest('hex');
  const eventRow = (id, eventType) => pool.query(
    `INSERT INTO payment_events (id, provider_event_id, body_sha256, event_type, source, order_id, payment_id, amount_paise, currency, received_at)
     VALUES ($1, $2, $3, $4, 'webhook', 'order_TESTevents01', 'pay_TESTevents01', 19900, 'INR', '2030-01-01T00:00:00.000Z')`,
    [`pe-${id}`, `evt_TEST${id}`, body(id), eventType]);
  await assertConstraintRejects(eventRow('unknown', 'refund.deleted'), '23514');
  await assertConstraintRejects(eventRow('downtime', 'payment.downtime.started'), '23514');
  const allowed = [
    'payment.authorized', 'payment.captured', 'payment.failed', 'order.paid', 'checkout.verified',
    'refund.created', 'refund.processed', 'refund.failed', 'refund.speed_changed',
    'payment.dispute.created', 'payment.dispute.won', 'payment.dispute.lost', 'payment.dispute.closed', 'payment.dispute.under_review', 'payment.dispute.action_required',
  ];
  for (const eventType of allowed) await eventRow(eventType.replaceAll('.', '_'), eventType);
  assert.equal((await one(pool, 'SELECT count(*)::int AS n FROM payment_events')).n, allowed.length);
  // The provider object id is a shaped id or nothing.
  await assertConstraintRejects(pool.query(
    `INSERT INTO payment_events (id, provider_event_id, event_type, source, provider_object_id, received_at)
     VALUES ('pe-badobj', 'evt_TESTbadobj', 'refund.processed', 'webhook', 'rfnd bad id!', '2030-01-01T00:00:00.000Z')`), '23514');
});

// Payment retention ledger (migration 093). Errors here are restrict_violation (23001), not the generic trigger exception, so the
// helper checks the SQLSTATE and the message.
const RESTRICT_VIOLATION = '23001';
const restricted = (promise, message) => assert.rejects(promise, error => {
  assert.equal(error.code, RESTRICT_VIOLATION, `expected restrict_violation, got ${error.code}: ${error.message}`);
  assert.equal(error.message, message);
  return true;
});
const dbIso = interval => `to_char((now() ${interval}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
// An application-supplied erased_at is ignored (the database stamps its own clock), so the value passed here proves exactly that.
const ERASED_NOW = '2026-12-01T10:00:00.000Z';

async function retentionOrder(pool, a, key, { paid = false, paidAt = '2040-01-15T10:00:00.000Z' } = {}) {
  const id = `sp-ret-${key}`;
  await pool.query(
    // Unpaid orders are marked superseded so that several can exist (one open order per household and plan, migration 075).
    `INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, amount_paise, currency, status, payment_id, paid_at, created_at, superseded_at)
     VALUES ($1, $2, $3, 'razorpay', $4, 19900, 'INR', $5, $6, $7, '2026-11-01T00:00:00.000Z', CASE WHEN $5 = 'paid' THEN NULL ELSE '2026-11-02T00:00:00.000Z' END)`,
    [id, a.household, a.adult, `order_TESTret${key}`, paid ? 'paid' : 'created', paid ? `pay_TESTret${key}` : null, paid ? paidAt : null]);
  return id;
}
const erase = (pool, id, erasedAt = ERASED_NOW) => pool.query('UPDATE policy_slot_payments SET erased_at = $1, adult_id = NULL WHERE id = $2', [erasedAt, id]);
const orderRow = (pool, id) => one(pool, 'SELECT erased_at, retain_until, paid_at, paid_recorded_at, status_rank FROM policy_slot_payments WHERE id = $1', [id]);
const retainUntil = async (pool, id) => (await orderRow(pool, id)).retain_until;
// Owner bypass for test setup only: an old erased order cannot be made through the guarded path (that is the point of the guard), so the
// trigger is disabled for one statement, exactly the right a superuser keeps (see the migration header).
async function ageOrder(pool, id, { erasedAt, retainUntil: until }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');  // one transaction: a failure rolls back, so the trigger is never left disabled
    await client.query('ALTER TABLE policy_slot_payments DISABLE TRIGGER policy_slot_payments_retention_update');
    await client.query('UPDATE policy_slot_payments SET erased_at = $1, retain_until = $2, adult_id = NULL WHERE id = $3', [erasedAt, until, id]);
    await client.query('ALTER TABLE policy_slot_payments ENABLE TRIGGER policy_slot_payments_retention_update');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
const minutesFromNow = async (pool, iso) => Math.abs((await one(pool, 'SELECT EXTRACT(EPOCH FROM (now() - $1::timestamptz)) AS s', [iso])).s) / 60;

test('payment orders keep their identity, compute retain_until from database time and cannot be deleted before it (migration 093)', postgresTestOptions(), async t => {
  const { pool, a } = await worlds(t);
  const fixed = 'policy_slot_payments identity and erasure columns are fixed';
  const kept = 'policy_slot_payments rows are kept until retain_until';

  // INSERT cannot pre-set the erasure columns (R9).
  const insertWith = (id, columns) => pool.query(
    `INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, amount_paise, currency, status, created_at, ${columns.name})
     VALUES ($1, $2, $3, 'razorpay', $4, 19900, 'INR', 'created', '2026-11-01T00:00:00.000Z', $5)`, [id, a.household, a.adult, `order_TEST${id}`, columns.value]);
  await restricted(insertWith('sp-ins-1', { name: 'erased_at', value: ERASED_NOW }), 'policy_slot_payments erasure columns are set by erasure only');
  await restricted(insertWith('sp-ins-2', { name: 'retain_until', value: '2020-01-01T00:00:00.000Z' }), 'policy_slot_payments erasure columns are set by erasure only');
  // paid_recorded_at is stamped by the database on insert of a paid row; an application value is dropped.
  await pool.query(
    `INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, amount_paise, currency, status, payment_id, paid_at, paid_recorded_at, created_at)
     VALUES ('sp-ins-3', $1, $2, 'razorpay', 'order_TESTins3', 19900, 'INR', 'paid', 'pay_TESTins3', '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')`, [a.household, a.adult]);
  assert.ok(await minutesFromNow(pool, (await orderRow(pool, 'sp-ins-3')).paid_recorded_at) < 5, 'paid_recorded_at is the database clock');
  proves('policy_slot_payments_retention_insert');

  // Unpaid order: erased_at is the DATABASE time (the 2026-12-01 value passed in is ignored), retain_until = erased_at + 30 days.
  const unpaid = await retentionOrder(pool, a, 'unpaid');
  assert.equal(await retainUntil(pool, unpaid), null, 'a live order has no retain_until');
  await erase(pool, unpaid);
  const unpaidRow = await orderRow(pool, unpaid);
  assert.ok(await minutesFromNow(pool, unpaidRow.erased_at) < 5, 'erased_at is the database clock, not the application value');
  assert.equal(unpaidRow.retain_until, expectedUnpaidRetainUntil(unpaidRow.erased_at));
  assert.equal((await one(pool, 'SELECT adult_id FROM policy_slot_payments WHERE id = $1', [unpaid])).adult_id, null);

  // Backdating (MAJOR 1): an old erased_at on an unpaid order is ignored, so the row is not deletable.
  const backdated = await retentionOrder(pool, a, 'backdated');
  await erase(pool, backdated, '2000-01-01T00:00:00.000Z');
  assert.ok(await minutesFromNow(pool, (await orderRow(pool, backdated)).erased_at) < 5);
  assert.ok((await retainUntil(pool, backdated)) > new Date().toISOString(), 'retention runs from now()');
  await restricted(pool.query('DELETE FROM policy_slot_payments WHERE id = $1', [backdated]), kept);
  // ... and so does a first-write paid_at far in the past: the basis is the later database-stamped payment time.
  const oldPaid = await retentionOrder(pool, a, 'old-paid', { paid: true, paidAt: '2000-01-01T00:00:00.000Z' });
  await erase(pool, oldPaid);
  const oldPaidRow = await orderRow(pool, oldPaid);
  assert.equal(oldPaidRow.retain_until, expectedPaidRetainUntil(oldPaidRow.paid_at, oldPaidRow.paid_recorded_at, oldPaidRow.erased_at));
  assert.ok(oldPaidRow.retain_until > new Date().toISOString());
  await restricted(pool.query('DELETE FROM policy_slot_payments WHERE id = $1', [oldPaid]), kept);

  // R3: the financial year ends 31 March 23:59:59.999 IST; paid_at either side of the boundary lands in different years (+8).
  // The dates are far in the future so the database-stamped payment time never becomes the later basis.
  const beforeBoundary = await retentionOrder(pool, a, 'fy-end', { paid: true, paidAt: '2040-03-31T18:29:59.999Z' });
  const afterBoundary = await retentionOrder(pool, a, 'fy-start', { paid: true, paidAt: '2040-03-31T18:30:00.000Z' });
  await erase(pool, beforeBoundary);
  await erase(pool, afterBoundary);
  assert.equal(await retainUntil(pool, beforeBoundary), '2048-03-31T18:29:59.999Z');
  assert.equal(await retainUntil(pool, afterBoundary), '2049-03-31T18:29:59.999Z');

  // The result never depends on the session time zone (every conversion names its zone).
  const client = await pool.connect();
  try {
    await client.query("SET TimeZone = 'America/New_York'");
    const zoned = await retentionOrder(pool, a, 'zoned', { paid: true, paidAt: '2040-03-31T18:29:59.999Z' });
    await client.query('UPDATE policy_slot_payments SET erased_at = $1, adult_id = NULL WHERE id = $2', [ERASED_NOW, zoned]);
    assert.equal(await retainUntil(pool, zoned), '2048-03-31T18:29:59.999Z');
    const zonedUnpaid = await retentionOrder(pool, a, 'zoned-unpaid');
    await client.query('UPDATE policy_slot_payments SET erased_at = $1, adult_id = NULL WHERE id = $2', [ERASED_NOW, zonedUnpaid]);
    assert.equal(await retainUntil(pool, zonedUnpaid), expectedUnpaidRetainUntil((await orderRow(pool, zonedUnpaid)).erased_at), '30 days, not a daylight-saving shifted 30 days');
  } finally {
    client.release();
  }

  // A capture after erasure moves the order to rank 1 and extends retention (R11 at row level); it never shortens it.
  const before = await retainUntil(pool, unpaid);
  await pool.query("UPDATE policy_slot_payments SET status = 'paid', payment_id = 'pay_TESTretunpaid', paid_at = '2026-12-05T10:00:00.000Z' WHERE id = $1", [unpaid]);
  const paidRow = await orderRow(pool, unpaid);
  assert.ok(await minutesFromNow(pool, paidRow.paid_recorded_at) < 5, 'paid_recorded_at is stamped when the order first reaches rank 1');
  assert.equal(paidRow.retain_until, expectedPaidRetainUntil(paidRow.paid_at, paidRow.paid_recorded_at, paidRow.erased_at));
  assert.ok(paidRow.retain_until > before, 'retention only grows');
  await pool.query("UPDATE policy_slot_payments SET updated_at = '2026-12-06T00:00:00.000Z' WHERE id = $1", [unpaid]);
  assert.equal(await retainUntil(pool, unpaid), paidRow.retain_until, 'an unrelated update keeps the value');
  // paid_recorded_at is set once: a direct write is overwritten.
  await pool.query("UPDATE policy_slot_payments SET paid_recorded_at = '2000-01-01T00:00:00.000Z' WHERE id = $1", [unpaid]);
  assert.equal((await orderRow(pool, unpaid)).paid_recorded_at, paidRow.paid_recorded_at);

  // R10: fixed columns, write-once columns and trigger-owned retain_until.
  const live = await retentionOrder(pool, a, 'live', { paid: true });
  await restricted(pool.query('UPDATE policy_slot_payments SET amount_paise = 100 WHERE id = $1', [live]), fixed);
  await restricted(pool.query('UPDATE policy_slot_payments SET household_id = $1 WHERE id = $2', [`${a.household}-other`, live]), fixed);
  await restricted(pool.query("UPDATE policy_slot_payments SET order_id = 'order_TESTother' WHERE id = $1", [live]), fixed);
  await restricted(pool.query("UPDATE policy_slot_payments SET paid_at = '2020-01-01T00:00:00.000Z' WHERE id = $1", [live]), fixed);
  await restricted(pool.query("UPDATE policy_slot_payments SET payment_id = 'pay_TESTother' WHERE id = $1", [live]), fixed);
  await restricted(pool.query('UPDATE policy_slot_payments SET adult_id = NULL WHERE id = $1', [live]), fixed);
  await restricted(pool.query('UPDATE policy_slot_payments SET erased_at = $1 WHERE id = $2', ['2026-12-02T00:00:00.000Z', beforeBoundary]), fixed);
  await restricted(pool.query('UPDATE policy_slot_payments SET erased_at = NULL WHERE id = $1', [beforeBoundary]), fixed);
  await restricted(pool.query('UPDATE policy_slot_payments SET adult_id = $1 WHERE id = $2', [a.adult, beforeBoundary]), fixed);
  assert.equal(await retainUntil(pool, beforeBoundary), '2048-03-31T18:29:59.999Z');
  // retain_until written by hand is overwritten by the trigger, on an erased row and on a live one.
  await pool.query("UPDATE policy_slot_payments SET retain_until = '2000-01-01T00:00:00.000Z' WHERE id = $1", [beforeBoundary]);
  assert.equal(await retainUntil(pool, beforeBoundary), '2048-03-31T18:29:59.999Z');
  await pool.query("UPDATE policy_slot_payments SET retain_until = '2000-01-01T00:00:00.000Z' WHERE id = $1", [live]);
  assert.equal(await retainUntil(pool, live), null);
  // Control: created_at and the status columns stay writable (tests/payments-reconcile.test.mjs back-dates created_at).
  assert.equal((await pool.query("UPDATE policy_slot_payments SET created_at = '2026-10-01T00:00:00.000Z' WHERE id = $1", [live])).rowCount, 1);
  proves('policy_slot_payments_retention_update');

  // DELETE only after the retention end, by the database clock.
  await restricted(pool.query('DELETE FROM policy_slot_payments WHERE id = $1', [live]), kept);
  await restricted(pool.query('DELETE FROM policy_slot_payments WHERE id = $1', [beforeBoundary]), kept);
  const expired = await retentionOrder(pool, a, 'expired');
  await ageOrder(pool, expired, { erasedAt: '2020-01-01T00:00:00.000Z', retainUntil: '2020-01-31T00:00:00.000Z' });
  assert.equal((await pool.query('DELETE FROM policy_slot_payments WHERE id = $1', [expired])).rowCount, 1);

  // MAJOR 2: captured money is kept even when the order stayed unpaid (a mismatched amount). A capture fact before erasure moves the
  // order to the financial-year branch; one that arrives after erasure blocks the delete although the stored retain_until has passed.
  const capture = (id, orderRow, receivedAt) => pool.query(
    `INSERT INTO payment_events (id, household_id, order_row_id, provider_event_id, event_type, source, order_id, payment_id, amount_paise, currency, received_at)
     VALUES ($1, $2, $3, $4, 'payment.captured', 'webhook', 'order_TESTcap', 'pay_TESTcap', 100, 'INR', $5)`, [id, a.household, orderRow, `evt_TEST${id}`, receivedAt]);
  const mismatched = await retentionOrder(pool, a, 'mismatch');
  await capture('pe-cap-1', mismatched, '2040-02-01T00:00:00.000Z');
  await erase(pool, mismatched);
  assert.equal(await retainUntil(pool, mismatched), '2048-03-31T18:29:59.999Z', 'a capture fact puts an unpaid order on the financial-year branch');
  // A capture fact dated long ago cannot shorten retention: erased_at (database clock) is part of the basis.
  const oldCapture = await retentionOrder(pool, a, 'old-capture');
  await capture('pe-cap-0', oldCapture, '2000-01-01T00:00:00.000Z');
  await erase(pool, oldCapture);
  const oldCaptureRow = await orderRow(pool, oldCapture);
  assert.equal(oldCaptureRow.retain_until, expectedPaidRetainUntil(oldCaptureRow.erased_at), 'never before the financial year of erasure plus 8 years');
  assert.ok(oldCaptureRow.retain_until > new Date().toISOString());
  await restricted(pool.query("DELETE FROM payment_events WHERE id = 'pe-cap-0'"), 'payment_events is append-only');
  await restricted(pool.query('DELETE FROM policy_slot_payments WHERE id = $1', [oldCapture]), kept);
  const lateCapture = await retentionOrder(pool, a, 'late-capture');
  await erase(pool, lateCapture);
  await ageOrder(pool, lateCapture, { erasedAt: '2020-01-01T00:00:00.000Z', retainUntil: '2020-01-31T00:00:00.000Z' });
  await capture('pe-cap-2', lateCapture, '2040-02-01T00:00:00.000Z');
  await restricted(pool.query('DELETE FROM policy_slot_payments WHERE id = $1', [lateCapture]), kept);
  await restricted(pool.query("DELETE FROM payment_events WHERE id = 'pe-cap-2'"), 'payment_events is append-only');
  proves('policy_slot_payments_retention_delete');

  // R13
  await restricted(pool.query('TRUNCATE policy_slot_payments CASCADE'), 'policy_slot_payments is append-only');
  proves('policy_slot_payments_no_truncate');
});

// Facts here are payment.failed, not a capture: a capture fact keeps its order for the financial-year branch (tested above).
test('payment events are append-only except orphan adoption, the 30-day orphan purge and the retention purge (migration 093)', postgresTestOptions(), async t => {
  const { pool, a } = await worlds(t);
  const event = (id, { household = null, order = null, receivedAt = "'2026-11-01T00:00:00.000Z'", amount = 19900 } = {}) => pool.query(
    `INSERT INTO payment_events (id, household_id, order_row_id, provider_event_id, event_type, source, order_id, payment_id, amount_paise, currency, received_at)
     VALUES ($1, $2, $3, $4, 'payment.failed', 'webhook', 'order_TESTevt', 'pay_TESTevt', $5, 'INR', ${receivedAt})`,
    [id, household, order, `evt_TEST${id}`, amount]);
  const quoted = iso => `'${iso}'`;
  const append = 'payment_events is append-only';

  // Orphan adoption (R5) changes only household_id and order_row_id, both from NULL.
  const order = await retentionOrder(pool, a, 'evt', { paid: true });
  await event('pe-orphan', { receivedAt: quoted('2026-11-01T00:00:00.000Z') });
  await restricted(pool.query('UPDATE payment_events SET household_id = $1, order_row_id = $2, amount_paise = 1 WHERE id = $3', [a.household, order, 'pe-orphan']), append);
  await restricted(pool.query("UPDATE payment_events SET error_code = 'X' WHERE id = $1", ['pe-orphan']), append);
  await restricted(pool.query('UPDATE payment_events SET household_id = $1 WHERE id = $2', [a.household, 'pe-orphan']), append);
  assert.equal((await pool.query('UPDATE payment_events SET household_id = $1, order_row_id = $2 WHERE id = $3', [a.household, order, 'pe-orphan'])).rowCount, 1);
  // Once linked, it cannot be moved or unlinked.
  await restricted(pool.query('UPDATE payment_events SET household_id = NULL, order_row_id = NULL WHERE id = $1', ['pe-orphan']), append);
  await restricted(pool.query('UPDATE payment_events SET received_at = $1 WHERE id = $2', ['2020-01-01T00:00:00.000Z', 'pe-orphan']), append);
  proves('payment_events_append_only_update');

  // Deletes: an orphan only after 30 days by the database clock (R7); a linked event only after its order's retain_until (R8).
  await event('pe-young', { receivedAt: dbIso("- interval '29 days'") });
  await event('pe-old', { receivedAt: dbIso("- interval '31 days'") });
  await restricted(pool.query("DELETE FROM payment_events WHERE id = 'pe-young'"), append);
  assert.equal((await pool.query("DELETE FROM payment_events WHERE id = 'pe-old'")).rowCount, 1);
  await restricted(pool.query("DELETE FROM payment_events WHERE id = 'pe-orphan'"), append);
  await erase(pool, order);
  await restricted(pool.query("DELETE FROM payment_events WHERE id = 'pe-orphan'"), append);
  const expired = await retentionOrder(pool, a, 'evt-expired');
  await event('pe-expired', { household: a.household, order: expired });
  await restricted(pool.query("DELETE FROM payment_events WHERE id = 'pe-expired'"), append);
  await ageOrder(pool, expired, { erasedAt: '2020-01-01T00:00:00.000Z', retainUntil: '2020-01-31T00:00:00.000Z' });
  assert.equal((await pool.query("DELETE FROM payment_events WHERE id = 'pe-expired'")).rowCount, 1);
  proves('payment_events_append_only_delete');

  await restricted(pool.query('TRUNCATE payment_events'), append);
  proves('payment_events_no_truncate');
});

test('insurer replies need an active owner, their own holding, grant and assistant turn, and never change (migration 083)', postgresTestOptions(), async t => {
  const { pool, a, b } = await worlds(t);
  await insert(pool, 'policy_holdings', { id: 'h-ir-a', household_id: a.household, document_id: a.document });
  await insert(pool, 'policy_holdings', { id: 'h-ir-b', household_id: b.household, document_id: b.document });
  await insert(pool, 'chat_threads', { id: 't-ir-a', household_id: a.household, holding_id: 'h-ir-a', created_by_adult_id: a.adult });
  await insert(pool, 'chat_turns', { id: 'u-ir-user', household_id: a.household, thread_id: 't-ir-a', turn_index: 0 });
  await insert(pool, 'chat_turns', { id: 'u-ir-assistant', household_id: a.household, thread_id: 't-ir-a', turn_index: 1, role: 'assistant', intent: 'coverage_question', answer_source: 'deterministic' });
  const member = await addAdult(pool, a.household, 'ir-member', { role: 'member' });
  const sealed = 'enc2.k1.AAAA.BBBB.CCCC';
  const reply = (id, overrides = {}) => {
    const row = {
      id, household_id: a.household, holding_id: 'h-ir-a', source_turn_id: null, member_ids: '{}', topic_keys: '{room_rent_limit}', provenance: 'user_pasted', status: 'extracted_unverified',
      question_enc: sealed, reply_text_enc: sealed, received_on: null, masked_count: 0, consent_grant_id: a.consent, created_by_adult_id: a.adult, created_at: at, ...overrides,
    };
    const columns = Object.keys(row);
    return pool.query(`INSERT INTO insurer_replies (${columns.join(', ')}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`, columns.map(column => row[column]));
  };
  await rejects(reply('ir-non-owner', { created_by_adult_id: member }), 'insurer reply must be added by an active owner of the household');
  await rejects(reply('ir-foreign-adult', { created_by_adult_id: b.adult }), 'insurer reply must be added by an active owner of the household');
  await rejects(reply('ir-foreign-holding', { holding_id: 'h-ir-b' }), 'insurer reply must match a holding of its household');
  await rejects(reply('ir-user-turn', { source_turn_id: 'u-ir-user' }), 'insurer reply must match an assistant turn of its household');
  await rejects(reply('ir-foreign-grant', { consent_grant_id: b.consent }), 'insurer reply must use a consent grant of its household');
  await rejects(reply('ir-bad-key', { topic_keys: '{Not A Key}' }), 'insurer reply topic keys must be registry-shaped names');
  await assert.rejects(reply('ir-plain', { reply_text_enc: 'plain text' }), /violates check constraint/);
  await assert.rejects(reply('ir-provenance', { provenance: 'insurer_sent' }), /violates check constraint/);
  await assert.rejects(reply('ir-status', { status: 'verified' }), /violates check constraint/);
  await assert.rejects(reply('ir-many-keys', { topic_keys: '{aaa,bbb,ccc,ddd,eee,fff,ggg,hhh,iii}' }), /violates check constraint/);
  await reply('ir-1', { source_turn_id: 'u-ir-assistant' });
  await assert.rejects(reply('ir-dup-turn', { source_turn_id: 'u-ir-assistant' }), /insurer_replies_one_per_turn|duplicate key/);
  proves('insurer_replies_scope_insert');
  await rejects(pool.query("UPDATE insurer_replies SET masked_count = 3 WHERE id = 'ir-1'"), 'insurer reply is immutable: delete it and add a new one');
  await rejects(pool.query("UPDATE insurer_replies SET holding_id = 'h-ir-b' WHERE id = 'ir-1'"), 'insurer reply is immutable: delete it and add a new one');
  await rejects(pool.query("UPDATE insurer_replies SET source_turn_id = NULL, reply_text_enc = 'enc2.k1.AAAA.BBBB.DDDD' WHERE id = 'ir-1'"), 'insurer reply is immutable: delete it and add a new one');
  // The one allowed change: the foreign key SET NULL when the source turn goes with its thread.
  await pool.query("DELETE FROM chat_threads WHERE id = 't-ir-a'");
  assert.equal((await pool.query("SELECT source_turn_id FROM insurer_replies WHERE id = 'ir-1'")).rows[0].source_turn_id, null);
  proves('insurer_replies_immutable');
});

test('reviewed product terms are append-only: only superseded_at may be stamped, once (migration 084)', postgresTestOptions(), async t => {
  const { pool } = await useTestDatabase(t);
  const term = {
    id: 'rpt-trigger-1', fss_version_id: 'synthetic-version-1', document_sha256: hex('a'), fact_key: 'waiting_ped', value_json: '{"months":36}', headline: true,
    page_number: 3, page_sha256: hex('b'), quote: 'synthetic quote for a waiting period', review_hash: hex('c'), reviewed_by: 'owner', reviewed_at: at,
    import_batch: 'synthetic-batch', created_at: at,
  };
  const columns = Object.keys(term);
  await pool.query(`INSERT INTO reviewed_product_terms (${columns.join(', ')}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`, columns.map(column => term[column]));
  await rejects(pool.query("UPDATE reviewed_product_terms SET quote = 'synthetic changed quote text' WHERE id = 'rpt-trigger-1'"), 'reviewed product term is append-only: only superseded_at may be stamped, once');
  await rejects(pool.query("UPDATE reviewed_product_terms SET superseded_at = $1, headline = false WHERE id = 'rpt-trigger-1'", [later]), 'reviewed product term is append-only: only superseded_at may be stamped, once');
  assert.equal((await pool.query("UPDATE reviewed_product_terms SET superseded_at = $1 WHERE id = 'rpt-trigger-1'", [later])).rowCount, 1);
  await rejects(pool.query("UPDATE reviewed_product_terms SET superseded_at = $1 WHERE id = 'rpt-trigger-1'", [later]), 'reviewed product term is append-only: only superseded_at may be stamped, once');
  await rejects(pool.query("UPDATE reviewed_product_terms SET superseded_at = NULL WHERE id = 'rpt-trigger-1'"), 'reviewed product term is append-only: only superseded_at may be stamped, once');
  assert.equal((await pool.query("DELETE FROM reviewed_product_terms WHERE id = 'rpt-trigger-1'")).rowCount, 1, 'DELETE stays allowed to retire a product');
  proves('reviewed_product_terms_immutable');
});

test('product term reads are append-only: only superseded_at may be stamped, once (migration 096)', postgresTestOptions(), async t => {
  const { pool } = await useTestDatabase(t);
  const read = {
    id: 'ptr-trigger-1', fss_version_id: 'synthetic-version-1', document_sha256: hex('a'), term_key: 'wait.ped', status: 'covered_after_wait', trust: 'extracted_unverified',
    reader: 'rule', agree_count: 1, value_json: '{"kind":"months","n":36,"unit":"months","per":null}', headline: true, page_number: 3, page_sha256: hex('b'),
    quote: 'synthetic quote for a waiting period', char_start: 10, char_end: 46, catalogue_version: 'policy-terms/v1', read_hash: hex('c'), read_batch: 'synthetic-batch', created_at: at,
  };
  const columns = Object.keys(read);
  await pool.query(`INSERT INTO product_term_reads (${columns.join(', ')}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`, columns.map(column => read[column]));
  await rejects(pool.query("UPDATE product_term_reads SET quote = 'synthetic changed quote text' WHERE id = 'ptr-trigger-1'"), 'product term read is append-only: only superseded_at may be stamped, once');
  await rejects(pool.query("UPDATE product_term_reads SET superseded_at = $1, headline = false WHERE id = 'ptr-trigger-1'", [later]), 'product term read is append-only: only superseded_at may be stamped, once');
  assert.equal((await pool.query("UPDATE product_term_reads SET superseded_at = $1 WHERE id = 'ptr-trigger-1'", [later])).rowCount, 1);
  await rejects(pool.query("UPDATE product_term_reads SET superseded_at = $1 WHERE id = 'ptr-trigger-1'", [later]), 'product term read is append-only: only superseded_at may be stamped, once');
  await rejects(pool.query("UPDATE product_term_reads SET superseded_at = NULL WHERE id = 'ptr-trigger-1'"), 'product term read is append-only: only superseded_at may be stamped, once');
  assert.equal((await pool.query("DELETE FROM product_term_reads WHERE id = 'ptr-trigger-1'")).rowCount, 1, 'DELETE stays allowed to retire a product');
  proves('product_term_reads_immutable');
});

test('product term reads: a regulator_standard row needs the exact irdai_match shape (migration 098)', postgresTestOptions(), async t => {
  const { pool } = await useTestDatabase(t);
  const regulatorRead = (id, overrides = {}) => ({
    id, fss_version_id: 'synthetic-version-1', document_sha256: hex('a'), term_key: 'excl.18', status: 'not_covered', trust: 'regulator_standard',
    reader: 'irdai_match', agree_count: 1, value_json: '{"kind":"none","n":null,"unit":"none","per":null}', headline: true, page_number: 3, page_sha256: hex('b'),
    quote: 'synthetic quote for a standard exclusion', char_start: 10, char_end: 50, catalogue_version: 'policy-terms/v1', read_hash: hex('c'), read_batch: 'synthetic-batch', created_at: at,
    ...overrides,
  });
  const insertRead = row => {
    const columns = Object.keys(row);
    const placeholders = columns.map((_, index) => '$' + (index + 1)).join(', ');
    return pool.query(`INSERT INTO product_term_reads (${columns.join(', ')}) VALUES (${placeholders})`, columns.map(column => row[column]));
  };
  await insertRead(regulatorRead('ptr-regulator-1'));
  const breaks = [
    { reader: 'rule' }, { reader: 'model_a' }, { status: 'covered' }, { term_key: 'cover.ayush' }, { term_key: 'excl.01' }, { term_key: 'excl.19' }, { headline: false },
    { agree_count: 2 }, { guard_flags: ['waiver_line'] }, { conditions: ['only after the first year'], headline: false }, { exceptions: ['except accidents'], headline: false },
  ];
  for (const [index, overrides] of breaks.entries()) {
    await assertConstraintRejects(insertRead(regulatorRead(`ptr-regulator-break-${index}`, overrides)), '23514');
  }
  // The reader and the trust only ever appear together.
  await assertConstraintRejects(insertRead(regulatorRead('ptr-regulator-break-reader', { trust: 'extracted_unverified' })), '23514');
  await assertConstraintRejects(insertRead(regulatorRead('ptr-regulator-break-trust', { reader: 'model_b', term_key: 'excl.05' })), '23514');
  // A machine row with the old trust still passes, and the stored regulator row stays append-only.
  await insertRead(regulatorRead('ptr-machine-1', { term_key: 'wait.ped', status: 'covered_after_wait', trust: 'extracted_unverified', reader: 'rule', headline: false }));
  await rejects(pool.query("UPDATE product_term_reads SET quote = 'synthetic changed quote text' WHERE id = 'ptr-regulator-1'"), 'product term read is append-only: only superseded_at may be stamped, once');
  assert.equal((await pool.query("UPDATE product_term_reads SET superseded_at = $1 WHERE id = 'ptr-regulator-1'", [later])).rowCount, 1);
  await rejects(pool.query("UPDATE product_term_reads SET superseded_at = $1 WHERE id = 'ptr-regulator-1'", [later]), 'product term read is append-only: only superseded_at may be stamped, once');
});

test('every critical trigger and every catalog trigger has a PostgreSQL behaviour test', postgresTestOptions(), async t => {
  const { pool } = await useTestDatabase(t);
  const catalog = (await pool.query("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname")).rows.map(row => row.tgname);
  const proven = provenTriggers();
  assert.deepEqual(criticalTriggers.filter(name => !proven.has(name)), [], 'critical triggers without a test');
  assert.deepEqual(catalog.filter(name => !proven.has(name)), [], 'catalog triggers without a test');
  assert.deepEqual([...proven].filter(name => !catalog.includes(name)), [], 'proven names that are not triggers');
  console.log(`trigger tests: ${proven.size} triggers proven, ${criticalTriggers.length} critical`);
});

test('C7: a memory conflict carries its slot scope (migration 097, TPR S2)', postgresTestOptions(), async t => {
  const { pool, a } = await worlds(t);
  const ok = 'enc2.k1.AAAA.BBBB.CCCC';
  await insert(pool, 'policy_holdings', { id: 'h-a', household_id: a.household, document_id: a.document, policy_id: a.policy });
  const fact = { household_id: a.household, holding_id: 'h-a', consent_grant_id: a.consent, source_document_id: a.document, source_page_id: a.page };
  await insert(pool, 'household_memory_facts', { ...fact, id: 'f-1', value_enc: ok });
  await insert(pool, 'household_memory_facts', { ...fact, id: 'f-2', source_tier: 'user_declaration', status: 'user_confirmed', declared_by_adult_id: a.adult, capture_method: 'typed', source_page_id: null, value_enc: ok });
  await rejects(insert(pool, 'memory_conflicts', { id: 'c-scope-mismatch', household_id: a.household, holding_id: 'h-a', scope_key: 'cataract', candidate_fact_ids: ['f-1', 'f-2'] }),
    'memory conflict candidates must be facts of its household and key');
  const scopedFact = (id, scopeKey, tier) => insert(pool, 'household_memory_facts', {
    ...fact, id, fact_key: 'sub_limit', scope_key: scopeKey, value_enc: ok,
    ...(tier === 'user_declaration' ? { source_tier: 'user_declaration', status: 'user_confirmed', declared_by_adult_id: a.adult, capture_method: 'typed', source_page_id: null } : {}),
  });
  await scopedFact('f-cat-own', 'cataract', 'own_pdf');
  await scopedFact('f-cat-decl', 'cataract', 'user_declaration');
  await scopedFact('f-card-own', 'cardiac', 'own_pdf');
  await scopedFact('f-card-decl', 'cardiac', 'user_declaration');
  await insert(pool, 'memory_conflicts', { id: 'c-cat', household_id: a.household, holding_id: 'h-a', fact_key: 'sub_limit', scope_key: 'cataract', candidate_fact_ids: ['f-cat-own', 'f-cat-decl'] });
  await insert(pool, 'memory_conflicts', { id: 'c-card', household_id: a.household, holding_id: 'h-a', fact_key: 'sub_limit', scope_key: 'cardiac', candidate_fact_ids: ['f-card-own', 'f-card-decl'] });
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM memory_conflicts WHERE holding_id = 'h-a' AND fact_key = 'sub_limit' AND resolution = 'pending'`)).rows[0].n, 2);
  await assert.rejects(insert(pool, 'memory_conflicts', { id: 'c-cat-dup', household_id: a.household, holding_id: 'h-a', fact_key: 'sub_limit', scope_key: 'cataract', candidate_fact_ids: ['f-cat-own', 'f-cat-decl'] }), /duplicate key/);
  await rejects(pool.query(`UPDATE memory_conflicts SET scope_key = 'x' WHERE id = 'c-cat'`), 'a memory conflict can only be resolved once; its candidates and slot are immutable');
});
