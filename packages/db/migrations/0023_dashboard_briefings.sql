-- F49 dashboard briefings: an explicit, worker-generated report over a bounded
-- immutable dashboard snapshot. The API only creates/reads; the worker owns the
-- model/budget path and completion writes.

CREATE TABLE nexus.dashboard_briefings (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  snapshot_id uuid NOT NULL,
  snapshot jsonb NOT NULL,
  snapshot_hash text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  sections jsonb NOT NULL DEFAULT '[]'::jsonb,
  cost_amount_microusd bigint,
  cost_basis text,
  error_code text,
  idempotency_key uuid NOT NULL,
  requested_by_id text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  CONSTRAINT dashboard_briefings_status_check CHECK (
    status IN ('queued', 'running', 'completed', 'failed')
  ),
  CONSTRAINT dashboard_briefings_snapshot_hash_check CHECK (
    snapshot_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT dashboard_briefings_cost_check CHECK (
    cost_amount_microusd IS NULL OR cost_amount_microusd >= 0
  ),
  CONSTRAINT dashboard_briefings_cost_basis_check CHECK (
    cost_basis IS NULL OR cost_basis IN ('estimated', 'reported', 'replay')
  ),
  CONSTRAINT dashboard_briefings_version_check CHECK (version >= 1),
  CONSTRAINT dashboard_briefings_sandbox_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT dashboard_briefings_idempotency_key UNIQUE (
    sandbox_id, idempotency_key
  )
);

CREATE INDEX dashboard_briefings_queue_idx
  ON nexus.dashboard_briefings (status, created_at);

CREATE INDEX dashboard_briefings_sandbox_created_idx
  ON nexus.dashboard_briefings (sandbox_id, created_at DESC, id DESC);

REVOKE ALL ON nexus.dashboard_briefings FROM PUBLIC;

GRANT SELECT, INSERT ON nexus.dashboard_briefings TO nexus_api;
GRANT SELECT, UPDATE ON nexus.dashboard_briefings TO nexus_worker;

-- The dashboard API reads redacted dead-letter counters for its attention panel.
-- It cannot insert, update or delete dead letters.
GRANT SELECT ON nexus.dead_letters TO nexus_api;
