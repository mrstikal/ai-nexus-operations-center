-- F57 reference-safe storage retention, holds and tombstones.
CREATE TABLE IF NOT EXISTS nexus.retention_holds (
  id uuid PRIMARY KEY,
  subject_type text NOT NULL CHECK (subject_type IN ('blob', 'document', 'sandbox', 'case')),
  subject_id uuid NOT NULL,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  created_by text NOT NULL CHECK (char_length(created_by) BETWEEN 1 AND 128),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  released_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS retention_holds_subject_idx
  ON nexus.retention_holds (subject_type, subject_id, released_at);

CREATE TABLE IF NOT EXISTS nexus.retention_tombstones (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL,
  sandbox_id uuid NOT NULL,
  blob_id uuid NOT NULL,
  document_version_id uuid NULL,
  storage_key text NOT NULL CHECK (
    storage_key ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
  ),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  reason text NOT NULL CHECK (reason IN ('expired_raw_blob')),
  tombstoned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_attempt_at timestamptz NULL,
  deleted_at timestamptz NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS retention_tombstones_blob_key
  ON nexus.retention_tombstones (blob_id);

CREATE TABLE IF NOT EXISTS nexus.retention_runs (
  id uuid PRIMARY KEY,
  idempotency_key uuid NOT NULL,
  requested_by text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('dry_run', 'execute')),
  state text NOT NULL CHECK (state IN ('pending', 'running', 'completed', 'failed')),
  batch_size integer NOT NULL CHECK (batch_size BETWEEN 1 AND 100),
  candidates integer NOT NULL DEFAULT 0,
  tombstoned integer NOT NULL DEFAULT 0,
  blobs_deleted integer NOT NULL DEFAULT 0,
  diagnostics_deleted integer NOT NULL DEFAULT 0,
  failure_detail text NULL,
  receipt jsonb NOT NULL DEFAULT '{}'::jsonb,
  lease_owner text NULL,
  lease_expires_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz NULL,
  version integer NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS retention_runs_pending_idx
  ON nexus.retention_runs (state, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS retention_runs_idempotency_key
  ON nexus.retention_runs (idempotency_key);

REVOKE ALL ON nexus.retention_holds, nexus.retention_tombstones, nexus.retention_runs
  FROM PUBLIC;

GRANT SELECT, INSERT ON nexus.retention_holds TO nexus_api;
GRANT UPDATE (released_at) ON nexus.retention_holds TO nexus_api;
GRANT SELECT, INSERT ON nexus.retention_runs TO nexus_api;
GRANT SELECT ON nexus.retention_tombstones TO nexus_api;

GRANT SELECT, INSERT, UPDATE ON nexus.retention_holds TO nexus_worker;
GRANT SELECT, INSERT, UPDATE ON nexus.retention_tombstones TO nexus_worker;
GRANT SELECT, INSERT, UPDATE ON nexus.retention_runs TO nexus_worker;

-- Tombstoning a raw blob is the only blob metadata change retention needs.
GRANT UPDATE (state) ON nexus.blobs TO nexus_worker;
-- Diagnostic trace rows are the only trace data eligible for retention deletion;
-- audit/approval/receipt/spend grants stay append-only.
GRANT DELETE ON nexus.trace_events TO nexus_worker;
