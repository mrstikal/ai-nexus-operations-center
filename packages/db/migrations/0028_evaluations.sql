-- F52 offline evaluation engine. Evaluation rows are diagnostic history: an
-- immutable run/summary and one case result per dataset case. The API role may
-- append and read them for F53/F54 reporting, but cannot rewrite or delete a
-- recorded result. Case isolation uses a fresh logical case_sandbox_id; no
-- business, approval or execution row is written by the offline engine.

CREATE TABLE nexus.evaluation_runs (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes(id),
  dataset_version text NOT NULL CHECK (char_length(dataset_version) BETWEEN 1 AND 100),
  dataset_hash text NOT NULL CHECK (dataset_hash ~ '^[0-9a-f]{64}$'),
  mode text NOT NULL CHECK (mode IN ('replay', 'live')),
  status text NOT NULL CHECK (
    status IN ('completed', 'quality_failed', 'budget_stopped', 'software_error')
  ),
  exit_code integer NOT NULL CHECK (exit_code IN (0, 2, 3, 4)),
  software_revision text NOT NULL CHECK (char_length(software_revision) BETWEEN 1 AND 200),
  seed text NOT NULL CHECK (char_length(seed) BETWEEN 1 AND 100),
  environment jsonb NOT NULL CHECK (jsonb_typeof(environment) = 'object'),
  summary jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT evaluation_runs_sandbox_id_id_key UNIQUE (sandbox_id, id)
);

CREATE INDEX evaluation_runs_dataset_idx
  ON nexus.evaluation_runs (sandbox_id, dataset_version, created_at DESC);

CREATE TABLE nexus.evaluation_results (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes(id),
  run_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  case_sandbox_id uuid NOT NULL,
  case_id text NOT NULL CHECK (char_length(case_id) BETWEEN 1 AND 100),
  scenario text NOT NULL CHECK (scenario IN ('supply', 'reconciliation', 'customer')),
  status text NOT NULL CHECK (status IN ('scored', 'invalid')),
  actual jsonb NOT NULL CHECK (jsonb_typeof(actual) = 'object'),
  labels jsonb NOT NULL CHECK (jsonb_typeof(labels) = 'object'),
  metrics jsonb NOT NULL CHECK (jsonb_typeof(metrics) = 'object'),
  failure_codes jsonb NOT NULL CHECK (jsonb_typeof(failure_codes) = 'array'),
  cost_microusd bigint NOT NULL CHECK (cost_microusd >= 0),
  cost_basis text NOT NULL CHECK (cost_basis IN ('estimated', 'reported', 'replay')),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT evaluation_results_run_case_key UNIQUE (run_id, case_id),
  CONSTRAINT evaluation_results_run_fk FOREIGN KEY (sandbox_id, run_id)
    REFERENCES nexus.evaluation_runs (sandbox_id, id)
);

CREATE INDEX evaluation_results_run_idx
  ON nexus.evaluation_results (run_id, created_at ASC);

CREATE INDEX evaluation_results_case_idx
  ON nexus.evaluation_results (sandbox_id, case_id);

REVOKE ALL ON nexus.evaluation_runs, nexus.evaluation_results FROM PUBLIC;

GRANT SELECT, INSERT ON nexus.evaluation_runs TO nexus_api;
GRANT SELECT, INSERT ON nexus.evaluation_results TO nexus_api;
GRANT SELECT ON nexus.evaluation_runs, nexus.evaluation_results TO nexus_worker;
