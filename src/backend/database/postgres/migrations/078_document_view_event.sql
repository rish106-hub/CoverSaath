-- Owner PDF view event (ADR 0044): adds 'document_view' to the closed app_events name list. Until now the journey map named the
-- event but the CHECK in 022_app_events.sql refused it, so normalizeEvent's row was never stored. Every existing name is kept.
-- 022 made the CHECK inline, so Postgres named it app_events_event_name_check. The drop has no existence guard, so a wrong name fails loudly; otherwise the old CHECK would stay and refuse 'document_view' rows. Row level security and revokes are untouched.
ALTER TABLE public.app_events DROP CONSTRAINT app_events_event_name_check;
ALTER TABLE public.app_events ADD CONSTRAINT app_events_event_name_check CHECK (event_name IN (
  'http_request', 'rate_limit_hit', 'provider_call', 'server_error', 'worker_event', 'consent_view', 'upload_attempt', 'readback_query', 'sign_in',
  'document_view'
));
