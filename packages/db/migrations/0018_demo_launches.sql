CREATE TABLE nexus.demo_launches (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes(id),
  scenario_id text NOT NULL,
  actor_id text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  case_id uuid NOT NULL,
  document_id uuid NOT NULL,
  event_id uuid NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 0,
  CONSTRAINT demo_launches_sandbox_case_fk FOREIGN KEY (sandbox_id, case_id)
    REFERENCES nexus.cases (sandbox_id, id),
  CONSTRAINT demo_launches_sandbox_id_id_key UNIQUE (sandbox_id, id)
);

CREATE UNIQUE INDEX demo_launches_actor_key
  ON nexus.demo_launches (sandbox_id, actor_id, idempotency_key);

CREATE INDEX demo_launches_scenario_idx
  ON nexus.demo_launches (sandbox_id, scenario_id, created_at DESC);

CREATE TABLE nexus.demo_launch_claims (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes(id),
  launch_id uuid NOT NULL,
  fixture_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT demo_launch_claims_fixture_key UNIQUE (sandbox_id, fixture_key)
);

CREATE INDEX demo_launch_claims_launch_idx
  ON nexus.demo_launch_claims (sandbox_id, launch_id);

GRANT SELECT, INSERT ON nexus.demo_launches TO nexus_api;
GRANT SELECT, INSERT, DELETE ON nexus.demo_launch_claims TO nexus_api;
