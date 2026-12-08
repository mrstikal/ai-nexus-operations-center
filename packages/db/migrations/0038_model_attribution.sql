-- F88 provider attribution. Requested routing is recorded before provider I/O;
-- the provider-reported serving identity and request id are recorded only when
-- the provider actually supplies them. Missing reported values stay NULL so a
-- consumer can distinguish unknown from a confirmed identity.

ALTER TABLE nexus.model_calls
  ADD COLUMN requested_model text,
  ADD COLUMN requested_transport text,
  ADD COLUMN upstream_constraint text,
  ADD COLUMN model_metadata_identity text,
  ADD COLUMN reported_provider text,
  ADD COLUMN reported_model text,
  ADD COLUMN provider_request_id text;

-- Legacy rows recorded the selected route in provider/model; keep the
-- requested identity honest without inventing a reported serving identity.
UPDATE nexus.model_calls
SET requested_model = model,
    requested_transport = provider,
    model_metadata_identity = config_revision
WHERE requested_model IS NULL;

ALTER TABLE nexus.model_calls
  ADD CONSTRAINT model_calls_attribution_lengths_check CHECK (
    (requested_model IS NULL OR length(requested_model) BETWEEN 1 AND 200)
    AND (requested_transport IS NULL OR length(requested_transport) BETWEEN 1 AND 100)
    AND (upstream_constraint IS NULL OR length(upstream_constraint) BETWEEN 1 AND 100)
    AND (model_metadata_identity IS NULL OR length(model_metadata_identity) BETWEEN 1 AND 200)
    AND (reported_provider IS NULL OR length(reported_provider) BETWEEN 1 AND 200)
    AND (reported_model IS NULL OR length(reported_model) BETWEEN 1 AND 200)
    AND (provider_request_id IS NULL OR length(provider_request_id) BETWEEN 1 AND 200)
  );

GRANT UPDATE (reported_provider, reported_model, provider_request_id)
  ON nexus.model_calls TO nexus_worker;

-- Briefing serving attribution is persisted with the result so the dashboard can
-- show requested versus reported identity after a restart.
ALTER TABLE nexus.dashboard_briefings
  ADD COLUMN attribution jsonb;

ALTER TABLE nexus.dashboard_briefings
  ADD CONSTRAINT dashboard_briefings_attribution_object_check CHECK (
    attribution IS NULL OR jsonb_typeof(attribution) = 'object'
  );
