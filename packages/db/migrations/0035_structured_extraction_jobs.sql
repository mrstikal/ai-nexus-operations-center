-- F85 durable standalone structured extraction jobs.
--
-- A job is created only after parser readiness and an explicit document
-- admission. It pins the admitted execution identity and owns the document
-- budget account that covers classification, extraction and any bounded
-- vision fallback in one place. Case-owned documents keep using their run's
-- admitted context and budget instead of creating a second owner.
CREATE TABLE nexus.structured_extraction_jobs (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  document_id uuid NOT NULL,
  document_version_id uuid NOT NULL,
  admission_id uuid NOT NULL REFERENCES nexus.operation_admissions (id),
  budget_account_id uuid,
  mode text NOT NULL,
  state text NOT NULL,
  max_microusd bigint NOT NULL,
  parser_status text NOT NULL,
  input_hash text NOT NULL,
  idempotency_key text NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  lease_owner text,
  lease_expires_at timestamptz,
  revision_id uuid,
  review_required boolean,
  review_reason text,
  vision_status text,
  vision_reason text,
  error_class text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  CONSTRAINT structured_extraction_jobs_mode_check CHECK (mode IN ('replay','live')),
  CONSTRAINT structured_extraction_jobs_state_check CHECK (
    state IN ('queued','running','succeeded','failed','cancelled')
  ),
  CONSTRAINT structured_extraction_jobs_amount_check CHECK (
    max_microusd >= 0 AND max_microusd <= 50000
  ),
  CONSTRAINT structured_extraction_jobs_parser_check CHECK (
    parser_status IN ('ready','needs_review','rejected')
  ),
  CONSTRAINT structured_extraction_jobs_attempt_check CHECK (
    attempt_count >= 0 AND attempt_count <= 3 AND max_attempts BETWEEN 1 AND 3
  ),
  CONSTRAINT structured_extraction_jobs_vision_check CHECK (
    vision_status IS NULL
    OR vision_status IN ('not_needed','skipped','extracted','review','unavailable')
  ),
  CONSTRAINT structured_extraction_jobs_lease_check CHECK (
    state <> 'running' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
  ),
  CONSTRAINT structured_extraction_jobs_sandbox_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT structured_extraction_jobs_idempotency_key UNIQUE (sandbox_id, idempotency_key)
);

CREATE UNIQUE INDEX structured_extraction_jobs_active_document_key
  ON nexus.structured_extraction_jobs (sandbox_id, document_id)
  WHERE state IN ('queued','running');
CREATE INDEX structured_extraction_jobs_claim_idx
  ON nexus.structured_extraction_jobs (state, lease_expires_at, created_at);
CREATE INDEX structured_extraction_jobs_document_idx
  ON nexus.structured_extraction_jobs (sandbox_id, document_id, created_at DESC);

REVOKE ALL ON nexus.structured_extraction_jobs FROM PUBLIC;
GRANT SELECT, INSERT ON nexus.structured_extraction_jobs TO nexus_api;
GRANT SELECT, UPDATE ON nexus.structured_extraction_jobs TO nexus_worker;
