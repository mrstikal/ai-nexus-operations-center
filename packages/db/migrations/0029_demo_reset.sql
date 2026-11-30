-- F56 non-destructive sandbox reset saga.
ALTER TABLE nexus.sandboxes DROP CONSTRAINT IF EXISTS sandboxes_status_check;
ALTER TABLE nexus.sandboxes
  ADD CONSTRAINT sandboxes_status_check
  CHECK (status IN ('active', 'inactive', 'retired'));

CREATE TABLE IF NOT EXISTS nexus.maintenance_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  reset_id uuid NULL,
  version integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO nexus.maintenance_state (singleton, enabled, reset_id, version)
VALUES (true, false, NULL, 0)
ON CONFLICT (singleton) DO NOTHING;

CREATE TABLE IF NOT EXISTS nexus.sandbox_resets (
  id uuid PRIMARY KEY,
  idempotency_key uuid NOT NULL,
  request_hash text NOT NULL,
  requested_by text NOT NULL,
  reason text NOT NULL,
  state text NOT NULL CHECK (state IN ('pending', 'running', 'blocked', 'completed', 'failed')),
  step text NOT NULL,
  source_sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes(id),
  target_sandbox_id uuid NULL,
  target_enterprise_sandbox_id uuid NULL,
  failure_code text NULL,
  failure_detail text NULL,
  lease_owner text NULL,
  lease_expires_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS sandbox_resets_idempotency_key
  ON nexus.sandbox_resets (idempotency_key);

-- At most one non-terminal reset exists, so two admins cannot race sagas.
CREATE UNIQUE INDEX IF NOT EXISTS sandbox_resets_active_key
  ON nexus.sandbox_resets ((true))
  WHERE state IN ('pending', 'running', 'blocked');

CREATE INDEX IF NOT EXISTS sandbox_resets_latest_idx
  ON nexus.sandbox_resets (created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS nexus.sandbox_reset_steps (
  reset_id uuid NOT NULL REFERENCES nexus.sandbox_resets(id),
  step text NOT NULL,
  expected_prior_state text NOT NULL,
  receipt jsonb NOT NULL,
  attempt_count integer NOT NULL CHECK (attempt_count >= 0),
  started_at timestamptz NOT NULL,
  completed_at timestamptz NULL,
  PRIMARY KEY (reset_id, step)
);

REVOKE ALL ON nexus.maintenance_state, nexus.sandbox_resets, nexus.sandbox_reset_steps
  FROM PUBLIC;
GRANT SELECT ON nexus.maintenance_state TO nexus_api;
GRANT SELECT, INSERT, UPDATE ON nexus.maintenance_state TO nexus_worker;
GRANT SELECT, INSERT, UPDATE ON nexus.sandbox_resets TO nexus_api, nexus_worker;
GRANT SELECT ON nexus.sandbox_reset_steps TO nexus_api;
GRANT SELECT, INSERT, UPDATE ON nexus.sandbox_reset_steps TO nexus_worker;

-- The worker creates the inactive target generation and atomically selects it.
GRANT INSERT, UPDATE ON nexus.sandboxes TO nexus_worker;
GRANT INSERT, UPDATE ON nexus.active_sandbox TO nexus_worker;
