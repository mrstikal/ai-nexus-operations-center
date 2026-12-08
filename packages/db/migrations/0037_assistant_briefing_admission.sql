-- F87 assistant and briefing admitted execution.
--
-- Each assistant run and dashboard briefing copies its F83 admission pin
-- (mode, exact non-secret model configuration, maximum and budget owner) onto
-- the durable owner row. Workers dispatch by that pin and never consult the
-- process-wide runtime mode. Legacy rows are backfilled explicitly as replay
-- with visible provenance; no live consent is inferred.

ALTER TABLE nexus.assistant_runs
  ADD COLUMN admission_id uuid,
  ADD COLUMN execution_context jsonb,
  ADD COLUMN config_revision text NOT NULL DEFAULT 'replay-legacy-v1',
  ADD COLUMN max_microusd bigint NOT NULL DEFAULT 0;

UPDATE nexus.assistant_runs
SET mode = 'replay',
    config_revision = 'replay-legacy-v1',
    max_microusd = 0,
    execution_context = jsonb_build_object(
      'admissionId', '00000000-0000-4000-8000-000000000000',
      'sandboxId', sandbox_id,
      'operationKind', 'assistant',
      'mode', 'replay',
      'configRevisionId', NULL,
      'configRevision', 'replay-legacy-v1',
      'configHash', 'cf4ecc31ac0082c2c87f821740063514503156d6c451362c2b3480a64fc4b025',
      'configContent', '{}'::jsonb,
      'promptHashes', '[]'::jsonb,
      'priceIdentity', 'checked-in-replay-v1',
      'maxMicrousd', '0',
      'inputHash', repeat('0', 64),
      'provenance', 'legacy-unadmitted-replay',
      'admittedAt', created_at,
      'expiresAt', created_at
    )
WHERE admission_id IS NULL;

ALTER TABLE nexus.assistant_runs
  ADD CONSTRAINT assistant_runs_admission_fk FOREIGN KEY (sandbox_id, admission_id)
    REFERENCES nexus.operation_admissions (sandbox_id, id),
  ADD CONSTRAINT assistant_runs_execution_context_check CHECK (
    execution_context IS NULL
    OR (
      jsonb_typeof(execution_context) = 'object'
      AND (execution_context->>'mode') IN ('replay','live')
      AND (execution_context->>'configHash') ~ '^[a-f0-9]{64}$'
    )
  ),
  ADD CONSTRAINT assistant_runs_max_microusd_check CHECK (max_microusd >= 0);

CREATE INDEX assistant_runs_admission_idx
  ON nexus.assistant_runs (sandbox_id, admission_id);

ALTER TABLE nexus.dashboard_briefings
  ADD COLUMN mode text NOT NULL DEFAULT 'replay',
  ADD COLUMN admission_id uuid,
  ADD COLUMN execution_context jsonb,
  ADD COLUMN config_revision text NOT NULL DEFAULT 'replay-legacy-v1',
  ADD COLUMN max_microusd bigint NOT NULL DEFAULT 0,
  ADD COLUMN usage_input_tokens integer,
  ADD COLUMN usage_output_tokens integer;

UPDATE nexus.dashboard_briefings
SET mode = 'replay',
    config_revision = 'replay-legacy-v1',
    max_microusd = 0,
    execution_context = jsonb_build_object(
      'admissionId', '00000000-0000-4000-8000-000000000000',
      'sandboxId', sandbox_id,
      'operationKind', 'briefing',
      'mode', 'replay',
      'configRevisionId', NULL,
      'configRevision', 'replay-legacy-v1',
      'configHash', 'cf4ecc31ac0082c2c87f821740063514503156d6c451362c2b3480a64fc4b025',
      'configContent', '{}'::jsonb,
      'promptHashes', '[]'::jsonb,
      'priceIdentity', 'checked-in-replay-v1',
      'maxMicrousd', '0',
      'inputHash', repeat('0', 64),
      'provenance', 'legacy-unadmitted-replay',
      'admittedAt', created_at,
      'expiresAt', created_at
    )
WHERE admission_id IS NULL;

ALTER TABLE nexus.dashboard_briefings
  ADD CONSTRAINT dashboard_briefings_mode_check CHECK (mode IN ('replay','live')),
  ADD CONSTRAINT dashboard_briefings_admission_fk FOREIGN KEY (sandbox_id, admission_id)
    REFERENCES nexus.operation_admissions (sandbox_id, id),
  ADD CONSTRAINT dashboard_briefings_execution_context_check CHECK (
    execution_context IS NULL
    OR (
      jsonb_typeof(execution_context) = 'object'
      AND (execution_context->>'mode') IN ('replay','live')
      AND (execution_context->>'configHash') ~ '^[a-f0-9]{64}$'
    )
  ),
  ADD CONSTRAINT dashboard_briefings_max_microusd_check CHECK (max_microusd >= 0),
  ADD CONSTRAINT dashboard_briefings_usage_check CHECK (
    (usage_input_tokens IS NULL AND usage_output_tokens IS NULL)
    OR (usage_input_tokens >= 0 AND usage_output_tokens >= 0)
  );

CREATE INDEX dashboard_briefings_admission_idx
  ON nexus.dashboard_briefings (sandbox_id, admission_id);
