ALTER TABLE nexus.cases
  ADD COLUMN origin text NOT NULL DEFAULT 'runtime',
  ADD COLUMN verified_discrepancy_minor bigint,
  ADD COLUMN discrepancy_evidence_id uuid;

ALTER TABLE nexus.cases
  ADD CONSTRAINT cases_origin_check CHECK (
    origin IN ('runtime', 'historical_import')
  );

ALTER TABLE nexus.cases
  ADD CONSTRAINT cases_verified_discrepancy_check CHECK (
    verified_discrepancy_minor IS NULL OR verified_discrepancy_minor >= 0
  );

ALTER TABLE nexus.cases
  ADD CONSTRAINT cases_discrepancy_evidence_fk FOREIGN KEY (
    sandbox_id, discrepancy_evidence_id
  ) REFERENCES nexus.evidence (sandbox_id, id);

CREATE INDEX cases_sandbox_status_discrepancy_idx
  ON nexus.cases (sandbox_id, status, verified_discrepancy_minor);

UPDATE nexus.cases
SET origin = 'historical_import'
WHERE id::text LIKE '70000000-%';

WITH latest_report AS (
  SELECT DISTINCT ON (e.sandbox_id, e.case_id)
    e.sandbox_id, e.case_id, e.id, e.captured_facts
  FROM nexus.evidence e
  WHERE e.kind = 'reconciliation_report'
    AND e.case_id IS NOT NULL
  ORDER BY e.sandbox_id, e.case_id, e.captured_at DESC, e.id DESC
)
UPDATE nexus.cases c
SET discrepancy_evidence_id = r.id,
    verified_discrepancy_minor = CASE
      WHEN r.captured_facts -> 'report' ->> 'outcome' = 'reconciled' THEN 0
      WHEN r.captured_facts -> 'report' -> 'totals' ->> 'netDifferenceMinor' IS NOT NULL
        THEN abs((r.captured_facts -> 'report' -> 'totals' ->> 'netDifferenceMinor')::bigint)
      ELSE NULL
    END
FROM latest_report r
WHERE c.sandbox_id = r.sandbox_id AND c.id = r.case_id;

CREATE TABLE nexus.assistant_conversations (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  case_id uuid,
  title text NOT NULL,
  version integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT assistant_conversations_version_check CHECK (
    version BETWEEN 1 AND 2147483647
  ),
  CONSTRAINT assistant_conversations_sandbox_id_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT assistant_conversations_case_fk FOREIGN KEY (sandbox_id, case_id)
    REFERENCES nexus.cases (sandbox_id, id)
);

CREATE INDEX assistant_conversations_sandbox_created_idx
  ON nexus.assistant_conversations (sandbox_id, created_at, id);

CREATE TABLE nexus.assistant_runs (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  case_id uuid,
  status text NOT NULL,
  mode text NOT NULL,
  question text NOT NULL,
  idempotency_key uuid,
  answer text,
  citations jsonb NOT NULL,
  cost_amount_microusd bigint,
  cost_basis text,
  error_code text,
  version integer NOT NULL,
  started_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT assistant_runs_status_check CHECK (
    status IN ('queued', 'running', 'completed', 'failed', 'cancelled')
  ),
  CONSTRAINT assistant_runs_mode_check CHECK (mode IN ('replay', 'live')),
  CONSTRAINT assistant_runs_version_check CHECK (
    version BETWEEN 1 AND 2147483647
  ),
  CONSTRAINT assistant_runs_cost_check CHECK (
    cost_amount_microusd IS NULL OR cost_amount_microusd >= 0
  ),
  CONSTRAINT assistant_runs_sandbox_id_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT assistant_runs_conversation_fk FOREIGN KEY (
    sandbox_id, conversation_id
  ) REFERENCES nexus.assistant_conversations (sandbox_id, id),
  CONSTRAINT assistant_runs_case_fk FOREIGN KEY (sandbox_id, case_id)
    REFERENCES nexus.cases (sandbox_id, id)
);

CREATE INDEX assistant_runs_conversation_idx
  ON nexus.assistant_runs (sandbox_id, conversation_id, created_at);

CREATE INDEX assistant_runs_queue_idx
  ON nexus.assistant_runs (status, created_at);

CREATE UNIQUE INDEX assistant_runs_idempotency_key_key
  ON nexus.assistant_runs (sandbox_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE nexus.assistant_messages (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  run_id uuid,
  role text NOT NULL,
  content text NOT NULL,
  citations jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT assistant_messages_role_check CHECK (role IN ('user', 'assistant')),
  CONSTRAINT assistant_messages_content_check CHECK (
    char_length(content) BETWEEN 1 AND 8000
  ),
  CONSTRAINT assistant_messages_sandbox_id_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT assistant_messages_conversation_fk FOREIGN KEY (
    sandbox_id, conversation_id
  ) REFERENCES nexus.assistant_conversations (sandbox_id, id),
  CONSTRAINT assistant_messages_run_fk FOREIGN KEY (sandbox_id, run_id)
    REFERENCES nexus.assistant_runs (sandbox_id, id)
);

CREATE INDEX assistant_messages_conversation_idx
  ON nexus.assistant_messages (sandbox_id, conversation_id, created_at, id);

CREATE TABLE nexus.assistant_run_events (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL,
  run_id uuid NOT NULL,
  sequence bigint NOT NULL,
  event text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT assistant_run_events_event_check CHECK (
    event IN ('status', 'tool', 'text_delta', 'final', 'error')
  ),
  CONSTRAINT assistant_run_events_sequence_check CHECK (
    sequence BETWEEN 1 AND 2147483647
  ),
  CONSTRAINT assistant_run_events_run_sequence_key UNIQUE (
    sandbox_id, run_id, sequence
  ),
  CONSTRAINT assistant_run_events_run_fk FOREIGN KEY (sandbox_id, run_id)
    REFERENCES nexus.assistant_runs (sandbox_id, id)
);

REVOKE ALL ON
  nexus.assistant_conversations,
  nexus.assistant_runs,
  nexus.assistant_messages,
  nexus.assistant_run_events
FROM PUBLIC;

GRANT SELECT, INSERT ON
  nexus.assistant_conversations,
  nexus.assistant_runs,
  nexus.assistant_messages,
  nexus.assistant_run_events
TO nexus_api;

GRANT UPDATE (version, updated_at) ON nexus.assistant_conversations
  TO nexus_api;

GRANT UPDATE (status, cancelled_at, version, updated_at)
  ON nexus.assistant_runs TO nexus_api;

GRANT SELECT, INSERT ON
  nexus.assistant_conversations,
  nexus.assistant_runs,
  nexus.assistant_messages,
  nexus.assistant_run_events
TO nexus_worker;

GRANT UPDATE (status, answer, citations, cost_amount_microusd, cost_basis,
              error_code, version, started_at, completed_at, cancelled_at,
              updated_at)
  ON nexus.assistant_runs TO nexus_worker;

GRANT UPDATE (version, updated_at) ON nexus.assistant_conversations
  TO nexus_worker;
