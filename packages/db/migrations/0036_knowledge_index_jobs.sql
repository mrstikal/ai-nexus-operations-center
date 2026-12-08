-- F86 explicit indexing and worker-backed hybrid retrieval.
--
-- A batch or a query job exists only after an explicit indexing admission and
-- pins the complete non-secret execution context (mode, model revision/hash,
-- prompt/price identity, maximum, actor provenance and expiry). Worker jobs
-- rebuild their embedder from that pin; publication, activation or feature-flag
-- changes alone never create one and never spend inference money.

CREATE TABLE nexus.knowledge_index_batches (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  admission_id uuid NOT NULL,
  budget_account_id uuid,
  mode text NOT NULL,
  state text NOT NULL,
  rebuild boolean NOT NULL DEFAULT false,
  max_microusd bigint NOT NULL,
  identity_space text NOT NULL,
  identity_model text NOT NULL,
  identity_dimensions integer NOT NULL,
  document_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  embedded_chunks integer NOT NULL DEFAULT 0,
  activated boolean NOT NULL DEFAULT false,
  target_generation integer,
  execution_context jsonb NOT NULL,
  input_hash text NOT NULL,
  idempotency_key text NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  lease_owner text,
  lease_expires_at timestamptz,
  error_class text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  CONSTRAINT knowledge_index_batches_mode_check CHECK (mode IN ('replay','live')),
  CONSTRAINT knowledge_index_batches_state_check CHECK (
    state IN ('queued','running','succeeded','failed','cancelled')
  ),
  CONSTRAINT knowledge_index_batches_amount_check CHECK (
    max_microusd >= 0 AND max_microusd <= 500000
  ),
  CONSTRAINT knowledge_index_batches_identity_check CHECK (
    length(identity_space) BETWEEN 1 AND 100
    AND length(identity_model) BETWEEN 1 AND 200
    AND identity_dimensions = 1536
  ),
  CONSTRAINT knowledge_index_batches_documents_check CHECK (
    jsonb_typeof(document_ids) = 'array'
    AND jsonb_array_length(document_ids) <= 100
  ),
  CONSTRAINT knowledge_index_batches_progress_check CHECK (
    embedded_chunks >= 0
  ),
  CONSTRAINT knowledge_index_batches_target_generation_check CHECK (
    target_generation IS NULL OR target_generation BETWEEN 1 AND 2147483647
  ),
  CONSTRAINT knowledge_index_batches_hash_check CHECK (
    input_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT knowledge_index_batches_attempt_check CHECK (
    attempt_count >= 0 AND attempt_count <= 3 AND max_attempts BETWEEN 1 AND 3
  ),
  CONSTRAINT knowledge_index_batches_lease_check CHECK (
    state <> 'running' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
  ),
  CONSTRAINT knowledge_index_batches_context_check CHECK (
    jsonb_typeof(execution_context) = 'object'
    AND (execution_context->>'mode') IN ('replay','live')
    AND (execution_context->>'configHash') ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT knowledge_index_batches_sandbox_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT knowledge_index_batches_idempotency_key UNIQUE (sandbox_id, idempotency_key),
  CONSTRAINT knowledge_index_batches_admission_fk FOREIGN KEY (sandbox_id, admission_id)
    REFERENCES nexus.operation_admissions (sandbox_id, id)
);

-- One admitted batch per sandbox at a time keeps two pinned identities from
-- starting competing generations. A terminal batch frees the slot.
CREATE UNIQUE INDEX knowledge_index_batches_active_key
  ON nexus.knowledge_index_batches (sandbox_id)
  WHERE state IN ('queued','running');
CREATE INDEX knowledge_index_batches_claim_idx
  ON nexus.knowledge_index_batches (state, lease_expires_at, created_at);
CREATE INDEX knowledge_index_batches_latest_idx
  ON nexus.knowledge_index_batches (sandbox_id, created_at DESC);

CREATE TABLE nexus.knowledge_query_jobs (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  admission_id uuid NOT NULL,
  budget_account_id uuid,
  mode text NOT NULL,
  state text NOT NULL,
  max_microusd bigint NOT NULL,
  query_text text NOT NULL,
  query_limit integer NOT NULL,
  policy_id text,
  document_kind text,
  effective_at timestamptz,
  result jsonb,
  execution_context jsonb NOT NULL,
  input_hash text NOT NULL,
  idempotency_key text NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3,
  lease_owner text,
  lease_expires_at timestamptz,
  error_class text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  CONSTRAINT knowledge_query_jobs_mode_check CHECK (mode IN ('replay','live')),
  CONSTRAINT knowledge_query_jobs_state_check CHECK (
    state IN ('queued','running','succeeded','failed','cancelled')
  ),
  CONSTRAINT knowledge_query_jobs_amount_check CHECK (
    max_microusd >= 0 AND max_microusd <= 500000
  ),
  CONSTRAINT knowledge_query_jobs_query_check CHECK (
    length(query_text) BETWEEN 1 AND 2000
  ),
  CONSTRAINT knowledge_query_jobs_limit_check CHECK (
    query_limit BETWEEN 1 AND 6
  ),
  CONSTRAINT knowledge_query_jobs_kind_check CHECK (
    document_kind IS NULL OR document_kind IN ('policy','informational','memory')
  ),
  CONSTRAINT knowledge_query_jobs_hash_check CHECK (
    input_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT knowledge_query_jobs_attempt_check CHECK (
    attempt_count >= 0 AND attempt_count <= 3 AND max_attempts BETWEEN 1 AND 3
  ),
  CONSTRAINT knowledge_query_jobs_lease_check CHECK (
    state <> 'running' OR (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
  ),
  CONSTRAINT knowledge_query_jobs_context_check CHECK (
    jsonb_typeof(execution_context) = 'object'
    AND (execution_context->>'mode') IN ('replay','live')
    AND (execution_context->>'configHash') ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT knowledge_query_jobs_result_check CHECK (
    result IS NULL
    OR (
      jsonb_typeof(result) = 'object'
      AND (result->>'mode') IN ('lexical','hybrid')
    )
  ),
  CONSTRAINT knowledge_query_jobs_sandbox_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT knowledge_query_jobs_idempotency_key UNIQUE (sandbox_id, idempotency_key),
  CONSTRAINT knowledge_query_jobs_admission_fk FOREIGN KEY (sandbox_id, admission_id)
    REFERENCES nexus.operation_admissions (sandbox_id, id)
);

CREATE INDEX knowledge_query_jobs_claim_idx
  ON nexus.knowledge_query_jobs (state, lease_expires_at, created_at);
CREATE INDEX knowledge_query_jobs_sandbox_idx
  ON nexus.knowledge_query_jobs (sandbox_id, created_at DESC);

REVOKE ALL ON
  nexus.knowledge_index_batches,
  nexus.knowledge_query_jobs
FROM PUBLIC;

GRANT SELECT, INSERT ON nexus.knowledge_index_batches TO nexus_api;
GRANT SELECT, UPDATE ON nexus.knowledge_index_batches TO nexus_worker;
GRANT SELECT, INSERT ON nexus.knowledge_query_jobs TO nexus_api;
GRANT SELECT, UPDATE ON nexus.knowledge_query_jobs TO nexus_worker;
