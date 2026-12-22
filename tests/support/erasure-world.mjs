import { parseRecordBody } from '../../src/contracts/capture-registry.js';
// Kitchen-sink synthetic household for the erasure proof (S3). Every household-scoped store gets at least one row, and every
// content column that can hold text carries a canary string, so "nothing is left" can be proven by SQL. Synthetic data only.
import { createHash } from 'node:crypto';
import { hex, insert, seedWorld, seedParameter, seedObservation, at, later } from './postgres-fixtures.mjs';

export async function seedErasureWorld(pool, services, key, { columnCrypto = services.columnCrypto } = {}) {
  const digest = name => createHash('sha256').update(`${key}:${name}`).digest('hex');
  const canary = name => `CANARY-${key}-${name}`;
  const ids = await seedWorld(pool, key);
  const q = (sql, params = []) => pool.query(sql, params);

  // People: the owner has a contact, a second adult holds an account in this household only, one dependent, one invited placeholder.
  await q('UPDATE adult_users SET display_name = $1, contact_email = $2, contact_phone = $3, contact_email_hash = $4 WHERE id = $5',
    [canary('owner-name'), `${canary('owner')}@example.test`.toLowerCase(), canary('owner-phone'), digest('email'), ids.adult]);
  await q('UPDATE household_members SET display_name = $1, relationship_label = $2, date_of_birth = $3, relationship = $4, aliases = $5 WHERE id = $6', [canary('owner-member'), canary('label'), '1980-01-01', 'self', columnCrypto.sealJson('household_members', 'aliases', ids.member, [canary('alias')]), ids.member]);
  ids.adult2 = `adult2-${key}`;
  await insert(pool, 'adult_users', { id: ids.adult2, display_name: canary('adult2-name'), contact_email: `${canary('adult2')}@example.test`.toLowerCase() });
  await insert(pool, 'household_roles', { id: `role2-${key}`, household_id: ids.household, adult_user_id: ids.adult2, role: 'member' });
  ids.member2 = `member2-${key}`;
  await insert(pool, 'household_members', { id: ids.member2, household_id: ids.household, adult_user_id: ids.adult2, display_name: canary('adult2-member') });
  ids.dependent = `dependent-${key}`;
  await insert(pool, 'household_members', { id: ids.dependent, household_id: ids.household, adult_user_id: null, member_kind: 'dependent', display_name: canary('dependent-name'), relationship_label: canary('dep-label'), date_of_birth: '2015-05-05', relationship: 'son', aliases: columnCrypto.sealJson('household_members', 'aliases', ids.dependent, [canary('dep-alias')]) });
  ids.placeholderAdult = `invited-${key}`;
  await insert(pool, 'adult_users', { id: ids.placeholderAdult, display_name: canary('invited-name'), account_status: 'invited' });
  ids.placeholder = `placeholder-${key}`;
  await insert(pool, 'household_members', { id: ids.placeholder, household_id: ids.household, adult_user_id: ids.placeholderAdult, display_name: canary('invited-member') });
  await insert(pool, 'api_sessions', { id: `session-${key}`, adult_user_id: ids.adult, token_sha256: digest('token') });
  await q(`INSERT INTO auth_identities (id, adult_user_id, issuer, subject_sha256, created_at) VALUES ($1, $2, 'test-issuer', $3, $4)`, [`identity-${key}`, ids.adult, digest('identity'), at]);
  await q('INSERT INTO case_participants (case_id, adult_user_id, participant_role, consent_grant_id, created_at) VALUES ($1, $2, $3, $4, $5)', [ids.case, ids.adult, 'requester', ids.consent, at]);

  // Consent.
  await insert(pool, 'consent_scopes', { id: `scope-${key}`, consent_grant_id: ids.consent, resource_type: 'document', resource_id: ids.document, action: 'collect', data_category: 'insurance_document' });
  ids.consent2 = `consent2-${key}`;
  await insert(pool, 'consent_grants', { id: ids.consent2, household_id: ids.household, subject_adult_id: ids.adult2 });
  // The revocation goes through the real path with free text: the reason must never reach the row or the (unerasable) audit
  // payload, so the canary below can appear nowhere after the fact.
  await services.consents.revoke({ id: `revocation-${key}`, grantId: ids.consent2, revokedByAdultId: ids.adult2, reason: canary('revocation-reason') });
  ids.consent3 = `consent3-${key}`;
  await insert(pool, 'consent_grants', { id: ids.consent3, household_id: ids.household, subject_adult_id: ids.adult2 });

  // Documents and what is read from them.
  await q('UPDATE document_uploads SET original_filename = $1 WHERE id = $2', [`${canary('filename')}.pdf`, ids.document]);
  await q('UPDATE source_pages SET extracted_text = $1, text_sha256 = $2 WHERE id = $3', [canary('page-text'), hex('c'), ids.page]);
  await q('UPDATE ocr_jobs SET result_json = $1, authorization_json = $2 WHERE id = $3', [JSON.stringify({ text: canary('ocr') }), JSON.stringify({ consentGrantId: ids.consent }), ids.ocr]);
  await insert(pool, 'document_blobs', { document_id: ids.document, household_id: ids.household, storage_key: digest('blob') });
  await insert(pool, 'policy_clauses', { id: `clause-${key}`, household_id: ids.household, case_id: ids.case, document_id: ids.document, text: canary('clause-text') });
  await insert(pool, 'policy_answers', { id: `answer-${key}`, household_id: ids.household, case_id: ids.case, requested_by_adult_id: ids.adult, question: canary('question'), document_ids_json: JSON.stringify([ids.document]), answer_json: JSON.stringify({ a: canary('answer') }) });
  // Provider call audit (migration 056): counts and a digest only.
  await insert(pool, 'provider_calls', { id: `call-${key}`, household_id: ids.household, purpose: 'chat_answer', provider: 'anthropic', model: 'claude-sonnet-5-5', redaction_report_json: JSON.stringify({ gatedSlots: 2, placeholders: 3 }), payload_sha256: digest('payload'), status: 'ok', turn_id: `turn-${key}` });
  // Analytics outbox (migration 057): an allowlisted event, a salted hash and closed-vocabulary properties; erased with the household.
  await insert(pool, 'analytics_outbox', { id: `analytics-${key}`, household_id: ids.household, event: 'cover_uploaded', distinct_id_hash: digest('distinct'), properties_json: JSON.stringify({ kind: 'policy_wording' }) });
  // A confirmed policy profile (migration 043). The sealed columns hold an envelope-shaped value carrying the canary.
  await insert(pool, 'policy_profiles', {
    id: `profile-${key}`, household_id: ids.household, case_id: ids.case, document_id: ids.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: `enc2.k1.${canary('policy-name')}`, policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: ids.adult,
  });
  // A policy fact and its evidence (migration 044). The sealed columns hold envelope-shaped values carrying the canary.
  await insert(pool, 'policy_facts', {
    id: `pfact-${key}`, household_id: ids.household, case_id: ids.case, document_id: ids.document, source_version: '1', fact_type: 'sum_insured', value_type: 'money', value_enum: null,
    currency: 'INR', amount_band: '5l_10l', value_enc: `enc2.k1.${canary('pfact-value')}`, raw_text_enc: `enc2.k1.${canary('pfact-raw')}`,
  });
  await insert(pool, 'fact_evidence', {
    id: `fev-${key}`, fact_id: `pfact-${key}`, household_id: ids.household, case_id: ids.case, document_id: ids.document, source_version: '1', quote_enc: `enc2.k1.${canary('pfact-quote')}`,
  });
  // Holdings and memory (migrations 048-052): every store gets a row; the sealed columns hold envelope-shaped values carrying the canary.
  ids.holding = `holding-${key}`;
  await insert(pool, 'policy_holdings', { id: ids.holding, household_id: ids.household, policy_id: ids.policy, document_id: ids.document });
  // A second document (the wording) linked to the holding (migration 065).
  ids.wording = `wording-${key}`;
  await insert(pool, 'document_uploads', { id: ids.wording, household_id: ids.household, case_id: ids.case, uploaded_by_adult_id: ids.adult, consent_grant_id: ids.consent, document_kind: 'policy_wording' });
  await insert(pool, 'holding_documents', { id: `hdoc-${key}`, household_id: ids.household, holding_id: ids.holding, document_id: ids.wording });
  await insert(pool, 'fss_handoffs', { id: `fssh-${key}`, household_id: ids.household, holding_id: ids.holding, request_id: `req-erasure-${key}`, state: 'queued', created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z' });
  // A superseded handoff (a decided, older row: the redrive keeps history), so erasure is proved for every row of the holding, not only the latest.
  await insert(pool, 'fss_handoffs', { id: `fssh-old-${key}`, household_id: ids.household, holding_id: ids.holding, request_id: `req-erasure-old-${key}`, state: 'no_match', created_at: '2025-12-01T00:00:00.000Z', updated_at: '2025-12-02T00:00:00.000Z', decided_at: '2025-12-02T00:00:00.000Z' });
  await insert(pool, 'holding_fss_links', { holding_id: ids.holding, household_id: ids.household, fss_product_id: `p-${key}`, matched_by: 'alias', confidence: 'low', matched_at: '2026-01-01T00:00:00.000Z' });
  await insert(pool, 'household_memory_facts', { id: `mfact-a-${key}`, household_id: ids.household, holding_id: ids.holding, consent_grant_id: ids.consent, source_document_id: ids.document, source_page_id: ids.page, value_enc: `enc2.k1.${canary('memory-value')}` });
  await insert(pool, 'household_memory_facts', { id: `mfact-b-${key}`, household_id: ids.household, holding_id: ids.holding, fact_class: 'product_term', source_tier: 'ida_wording', status: 'reviewed_reference', consent_grant_id: ids.consent, source_document_id: ids.document, reference_ref_enc: `enc2.k1.${canary('memory-ref')}`, value_enc: `enc2.k1.${canary('memory-value2')}`, fact_key: 'room_rent_limit' });
  await insert(pool, 'household_memory_facts', { id: `mfact-c-${key}`, household_id: ids.household, holding_id: ids.holding, source_tier: 'user_declaration', status: 'user_confirmed', consent_grant_id: ids.consent, declared_by_adult_id: ids.adult, capture_method: 'typed', value_enc: `enc2.k1.${canary('memory-value3')}` });
  await insert(pool, 'memory_conflicts', { id: `mconf-${key}`, household_id: ids.household, holding_id: ids.holding, candidate_fact_ids: [`mfact-a-${key}`, `mfact-c-${key}`] });
  await insert(pool, 'member_declarations', { id: `decl-${key}`, household_id: ids.household, member_id: ids.dependent, consent_grant_id: ids.consent, declared_by_adult_id: ids.adult, label_enc: `enc2.k1.${canary('declaration')}` });
  // Holding members (migration 076): one row read from the document and one the owner added; sealed columns hold envelope-shaped canaries.
  await q(`INSERT INTO holding_members (id, household_id, holding_id, source, document_id, consent_grant_id, row_key, printed_name_enc, relation_printed, listed_conditions_enc, insured_since_enc, age_band_enc, page, block_index, state, created_at, updated_at)
    VALUES ($1, $2, $3, 'document', $4, $5, $6, $7, 'son', $8, $9, $11, 1, 0, 'read', $10, $10)`,
  [`hmem-a-${key}`, ids.household, ids.holding, ids.document, ids.consent, digest('hmem-a').slice(0, 32), `enc2.k1.${canary('holding-member-name')}`, `enc2.k1.${canary('holding-member-conditions')}`, `enc2.k1.${canary('holding-member-since')}`, at, `enc2.k1.${canary('holding-member-age-band')}`]);
  await q(`INSERT INTO holding_members (id, household_id, holding_id, source, consent_grant_id, row_key, member_id, relation_to_owner, state, created_at, updated_at)
    VALUES ($1, $2, $3, 'owner_added', $4, $5, $6, 'son', 'confirmed', $7, $7)`,
  [`hmem-b-${key}`, ids.household, ids.holding, ids.consent, ids.dependent, ids.dependent, at]);
  await insert(pool, 'premium_payments', { id: `ppay-${key}`, household_id: ids.household, holding_id: ids.holding, consent_grant_id: ids.consent, paid_via: 'agent', amount_enc: `enc2.k1.${canary('premium')}`, agent_name_enc: `enc2.k1.${canary('agent-name')}`, agent_code_enc: `enc2.k1.${canary('agent-code')}` });
  await insert(pool, 'premium_dues', { id: `pdue-${key}`, household_id: ids.household, holding_id: ids.holding, consent_grant_id: ids.consent, amount_enc: `enc2.k1.${canary('due')}` });
  await insert(pool, 'policy_slot_payments', { id: `pslot-${key}`, household_id: ids.household, adult_id: ids.adult, order_id: `order_${key}`, payment_id: `pay_${key}`, status: 'paid', paid_at: '2026-01-01T00:00:00.000Z' });
  // payment_events has no insert() fixture default (the shared fixture file is outside this task); a plain INSERT seeds the one row.
  await q(`INSERT INTO payment_events (id, household_id, order_row_id, provider_event_id, event_type, source, order_id, payment_id, amount_paise, currency, received_at)
    VALUES ($1, $2, $3, $4, 'payment.captured', 'webhook', $5, $6, 19900, 'INR', $7)`,
  [`pevt-${key}`, ids.household, `pslot-${key}`, `evt_TEST${key}`, `order_${key}`, `pay_${key}`, '2026-01-01T00:00:00.000Z']);
  // Memory chunks and chat (migrations 053-054): every store gets a row; sealed columns hold envelope-shaped values carrying the canary.
  await insert(pool, 'memory_chunks', { id: `mchunk-${key}`, household_id: ids.household, holding_id: ids.holding, consent_grant_id: ids.consent, source_document_id: ids.document, chunk_text_enc: `enc2.k1.${canary('chunk-text')}` });
  // Policy digest (migration 074): sealed columns hold envelope-shaped values carrying the canary.
  await q(`INSERT INTO policy_digests (id, household_id, holding_id, status, digest_md_enc, line_index_enc, source_fingerprint, fss_version_id, pack_signature, own_document_ids, own_consent_grant_ids, model_consent_grant_id, prompt_version, model_id, sections_built, line_ids, built_at, updated_at)
    VALUES ($1, $2, $3, 'ready', $4, $5, $6, 'v-1', $6, $7, $8, $9, 'policy-digest-v1', 'model-x', $10, $11, $12, $12)`,
  [`pdig-${key}`, ids.household, ids.holding, `enc2.k1.${canary('digest-md')}`, `enc2.k1.${canary('line-index')}`, digest('digest-fp'), [ids.document], [ids.consent], ids.consent, ['sum_insured'], [`dl_${digest('line').slice(0, 16)}`], at]);
  await insert(pool, 'chat_threads', { id: `thread-${key}`, household_id: ids.household, holding_id: ids.holding, created_by_adult_id: ids.adult });
  await insert(pool, 'chat_turns', { id: `turn-${key}`, household_id: ids.household, thread_id: `thread-${key}`, content_enc: `enc2.k1.${canary('turn-content')}`, input_kind: 'voice', transcript_enc: `enc2.k1.${canary('turn-transcript')}` });
  await insert(pool, 'chat_turns', { id: `turn-a-${key}`, household_id: ids.household, thread_id: `thread-${key}`, turn_index: 1, role: 'assistant', content_enc: `enc2.k1.${canary('turn-answer')}` });
  await insert(pool, 'retrieval_traces', { id: `trace-${key}`, household_id: ids.household, thread_id: `thread-${key}`, turn_id: `turn-a-${key}`, holding_ids: [ids.holding], fact_ids: [`mfact-a-${key}`], chunk_ids: [`mchunk-${key}`] });
  await insert(pool, 'catalogue_reviewer_grants', { id: `crg-${key}`, household_id: ids.household, adult_user_id: ids.adult, granted_by: ids.adult, case_id: ids.case });

  await insert(pool, 'catalogue_reviews', { id: `review2-${key}`, household_id: ids.household, case_id: ids.case, grant_id: `crg-${key}`, reviewer_adult_id: ids.adult, document_id: ids.document, fact_key: hex('f'), fact_json: JSON.stringify({ f: canary('review-fact') }) });

  // Policies and evidence.
  await q('UPDATE policies SET household_id = household_id, policy_number_masked = $1, starts_on = $2, ends_on = $3 WHERE id = $4', [canary('policy-number'), '2026-01-01', '2026-12-31', ids.policy]);
  await insert(pool, 'policy_members', { policy_id: ids.policy, household_member_id: ids.dependent });
  ids.fact2 = `fact2-${key}`;
  await insert(pool, 'evidence_facts', { id: ids.fact2, household_id: ids.household, case_id: ids.case, subject_member_id: ids.dependent, policy_id: ids.policy, epistemic_state: 'known', value_json: JSON.stringify({ v: canary('pfact-value') }), statement_adult_id: ids.adult });
  await insert(pool, 'fact_conflicts', { id: `conflict-${key}`, left_fact_id: ids.fact, right_fact_id: ids.fact2 });

  // Workflow.
  ids.task = `task-${key}`;
  ids.task2 = `task2-${key}`;
  await insert(pool, 'workflow_tasks', { id: ids.task, workflow_run_id: ids.run, input_json: JSON.stringify({ i: canary('task-input') }), output_json: JSON.stringify({ o: canary('task-output') }), last_error_message: canary('task-error') });
  await insert(pool, 'workflow_tasks', { id: ids.task2, workflow_run_id: ids.run, parent_task_id: ids.task });
  await insert(pool, 'workflow_task_dependencies', { workflow_task_id: ids.task2, depends_on_task_id: ids.task });
  await q('INSERT INTO workflow_events (workflow_run_id, workflow_task_id, event_type, event_payload_json, occurred_at) VALUES ($1, $2, $3, $4, $5)', [ids.run, ids.task, 'task.completed', JSON.stringify({ p: canary('event') }), at]);
  await q(`INSERT INTO reviewer_findings (id, workflow_run_id, workflow_task_id, reviewer_kind, severity, finding_code, message, created_at) VALUES ($1, $2, $3, 'evidence', 'info', 'CODE', $4, $5)`, [`finding-${key}`, ids.run, ids.task, canary('finding'), at]);
  await insert(pool, 'release_gates', { id: `gate-${key}`, workflow_run_id: ids.run });
  await q('UPDATE workflow_runs SET input_json = $1 WHERE id = $2', [JSON.stringify({ authorizedSources: [{ documentId: ids.document }], sourcePages: [{ documentId: ids.document, sourceId: ids.page, version: 'version-1', page: 2, text: canary('run-excerpt') }], note: canary('run-input') }), ids.run]);
  await insert(pool, 'human_approvals', { id: `approval-${key}`, case_id: ids.case, adult_user_id: ids.adult, consent_grant_id: ids.consent, target_id: ids.case });
  await insert(pool, 'integration_outbox', { id: `outbox-${key}`, case_id: ids.case, consent_grant_id: ids.consent, payload_json: JSON.stringify({ p: canary('outbox') }) });
  await insert(pool, 'coverage_graph_snapshots', { id: `graph-${key}`, household_id: ids.household, case_id: ids.case, graph_json: JSON.stringify({ g: canary('graph') }), generated_by_run_id: ids.run });
  await insert(pool, 'coverage_graph_nodes', { id: `node1-${key}`, snapshot_id: `graph-${key}`, label: canary('node'), source_fact_id: ids.fact2 });
  await insert(pool, 'coverage_graph_nodes', { id: `node2-${key}`, snapshot_id: `graph-${key}`, label: canary('node2') });
  await insert(pool, 'coverage_graph_edges', { id: `edge-${key}`, snapshot_id: `graph-${key}`, from_node_id: `node1-${key}`, to_node_id: `node2-${key}` });

  // Parameters and structuring.
  const parameter = await seedParameter(pool, ids);
  ids.parameter = parameter.record;
  ids.observation = await seedObservation(pool, ids, ids.parameter, { value_json: JSON.stringify({ v: canary('observation') }) });
  await insert(pool, 'coverage_parameter_resolutions', { parameter_record_id: ids.parameter, resolution_state: 'extracted_unverified', resolved_value_json: JSON.stringify({ v: canary('resolved') }), resolved_observation_id: ids.observation, transition_authority: 'model' });
  await q(`INSERT INTO coverage_parameter_acquisitions (parameter_record_id, acquisition_state, requested_at, updated_by, updated_at) VALUES ($1, 'requested', $2, 'test', $3) ON CONFLICT DO NOTHING`, [ids.parameter, at, at]).catch(() => undefined);
  ids.structuringRun = `sr-${key}`;
  await insert(pool, 'policy_structuring_runs', { id: ids.structuringRun, household_id: ids.household, case_id: ids.case, workflow_run_id: ids.run, document_id: ids.document });
  await insert(pool, 'proposed_parameters', { id: `pp-${key}`, structuring_run_id: ids.structuringRun, household_id: ids.household, document_id: ids.document, source_page_id: ids.page, label: canary('proposal-label'), value_json: JSON.stringify({ text: canary('proposal') }) });
  await insert(pool, 'policy_structuring_jobs', { id: `job-${key}`, household_id: ids.household, case_id: ids.case, workflow_run_id: ids.run, document_id: ids.document, consent_grant_id: ids.consent });

  // User-stated data, sealed by the repositories.
  // Setup failures must fail the proof, never reduce its coverage silently.
  await services.profileAnswers.upsert({ householdId: ids.household, caseId: ids.case, adultUserId: ids.adult, answers: new Map([['city', canary('city')], ['state', canary('state')]]) });
  const userData = services.userDataRepository;
  await userData.setPermission({ householdId: ids.household, adultId: ids.adult, permission: 'location', state: 'granted', surface: 'settings', wordingVersion: 'v1', ifMatch: null });
  await userData.setPreferences({ householdId: ids.household, adultId: ids.adult, prefs: { language: canary('prefs') }, ifMatch: null });
  await userData.setOnboarding({ householdId: ids.household, adultId: ids.adult, state: { step: canary('onboarding') }, completed: true, ifMatch: null });
  await userData.setScenario({ householdId: ids.household, adultId: ids.adult, tool: 'tax', inputs: { v: canary('scenario') }, ifMatch: null });
  await userData.setPlace({ householdId: ids.household, adultId: ids.adult, memberId: ids.dependent, place: { kind: 'registered_address', slot: null, label: canary('place-label'), source: 'user_typed', precision: 'exact', payload: { line: canary('address') } }, ifMatch: null }).catch(error => { throw new Error(`setPlace: ${error.code ?? error.message}`); });

  // A sealed person record about the dependent; the household sweep and member erasure must reach it.
  await services.personRecordRepository.set({ householdId: ids.household, adultId: ids.adult, type: 'member_note', slot: 'main', memberId: ids.dependent,
    parsed: parseRecordBody('member_note', { data: { note: canary('person-record') } }) });

  // Queued worker job (identifiers only, no document or grant): only the household sweep reaches it.
  await q(`INSERT INTO job_queue (id, kind, household_id, payload_json) VALUES ($1, 'ocr.page', $2, '{}')`, [`job-${key}`, ids.household]);

  // Telemetry and idempotency.
  await q(`INSERT INTO household_sync_state (household_id, min_seq, updated_at) VALUES ($1, 0, '2030-01-01T00:00:00.000Z')`, [ids.household]);
  await q(`INSERT INTO app_events (occurred_at, expires_at, event_name, household_id, adult_user_id, case_id, consent_grant_id, route) VALUES (now(), now() + interval '1 day', 'http_request', $1, $2, $3, $4, '/x')`, [ids.household, ids.adult, ids.case, ids.consent]);
  await q(`INSERT INTO idempotency_keys (scope, idempotency_key, request_digest, response_status, response_json, expires_at, created_at) VALUES ($1, $2, $3, 201, $4, $5, $6)`,
    [`document-upload:${ids.adult}:${ids.case}`, `key-${key}`, hex('d'), JSON.stringify({ document: { id: ids.document, filename: canary('idem-filename') } }), later, at]);
  await q(`INSERT INTO idempotency_keys (scope, idempotency_key, request_digest, response_status, response_json, expires_at, created_at, household_id, case_id) VALUES ($1, $2, $3, 202, $4, $5, $6, $7, $8)`,
    ['analysis_run', `run-key-${key}`, hex('d'), JSON.stringify({ runId: ids.run }), later, at, ids.household, ids.case]);
  await q('INSERT INTO audit_events (household_id, case_id, actor_type, actor_id, action, resource_type, resource_id, event_payload_json, event_hash, occurred_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
    [ids.household, ids.case, 'system', 'seed', 'case.created', 'case', ids.case, '{"triggerType":"renewal"}', digest('audit'), at]);
  ids.canaryPrefix = `CANARY-${key}-`;
  return ids;
}

// Independent re-computation of the retention date the database trigger sets for a PAID order (migration 093): 31 March 23:59:59.999
// IST of the Indian financial year containing paid_at, plus 8 years, as UTC ISO text. Written without SQL so a wrong trigger cannot
// agree with it by accident. FOR LEGAL REVIEW: the 8 years are an engineering placeholder.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
export function expectedPaidRetainUntil(...basisTimes) {
  // The basis is the latest of paid_at, paid_recorded_at and the first capture fact (all database-stamped or provider times).
  const latest = Math.max(...basisTimes.filter(Boolean).map(time => new Date(time).getTime()));
  const ist = new Date(latest + IST_OFFSET_MS);
  const financialYearEnd = ist.getUTCFullYear() + (ist.getUTCMonth() >= 3 ? 1 : 0);
  return new Date(Date.UTC(financialYearEnd + 8, 2, 31, 23, 59, 59, 999) - IST_OFFSET_MS).toISOString();
}

// retain_until of an order that never captured money: erased_at + 30 days.
export const expectedUnpaidRetainUntil = erasedAtIso => new Date(new Date(erasedAtIso).getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
