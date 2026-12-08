-- F83 explicit operation admission, immutable execution pins and bounded
-- spending scopes.
--
-- Every operation that can spend inference money stores an admitted execution
-- identity: mode, exact non-secret model configuration, prices/prompts
-- identity, server hard cap, caller-lowered maximum, actor/consent and input
-- hash. Workflow runs copy that identity onto the durable journal row and
-- workers rebuild their gateway from it instead of the currently active
-- revision. A preview is persisted first so a changed input/config/price can
-- invalidate the authorization before money is reserved.

CREATE TABLE nexus.operation_admissions (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  operation_kind text NOT NULL,
  mode text NOT NULL,
  state text NOT NULL,
  config_revision_id uuid,
  config_revision text NOT NULL,
  config_hash text NOT NULL,
  config_content jsonb NOT NULL,
  prompt_hashes jsonb NOT NULL,
  price_identity text NOT NULL,
  config_expires_at timestamptz,
  hard_cap_microusd bigint NOT NULL,
  max_microusd bigint NOT NULL,
  input_hash text NOT NULL,
  preview_hash text NOT NULL,
  provenance text NOT NULL,
  actor_kind text NOT NULL,
  actor_id text NOT NULL,
  actor_roles jsonb NOT NULL,
  consent_at timestamptz,
  idempotency_key text,
  budget_account_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  admitted_at timestamptz,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT operation_admissions_kind_check CHECK (
    operation_kind IN (
      'supply','reconciliation','customer','document','assistant','briefing','indexing'
    )
  ),
  CONSTRAINT operation_admissions_mode_check CHECK (mode IN ('replay','live')),
  CONSTRAINT operation_admissions_state_check CHECK (
    state IN ('preview','admitted','revoked','expired')
  ),
  CONSTRAINT operation_admissions_hash_check CHECK (
    config_hash ~ '^[a-f0-9]{64}$'
    AND input_hash ~ '^[a-f0-9]{64}$'
    AND preview_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT operation_admissions_prompts_check CHECK (
    jsonb_typeof(prompt_hashes) = 'array'
    AND jsonb_array_length(prompt_hashes) <= 10
  ),
  CONSTRAINT operation_admissions_roles_check CHECK (
    jsonb_typeof(actor_roles) = 'array' AND jsonb_array_length(actor_roles) <= 5
  ),
  CONSTRAINT operation_admissions_amounts_check CHECK (
    hard_cap_microusd >= 0
    AND max_microusd >= 0
    AND max_microusd <= hard_cap_microusd
  ),
  CONSTRAINT operation_admissions_identity_check CHECK (
    (state = 'preview' AND admitted_at IS NULL)
    OR (state IN ('admitted','revoked','expired') AND admitted_at IS NOT NULL)
  ),
  CONSTRAINT operation_admissions_consent_check CHECK (
    state <> 'admitted' OR mode = 'replay' OR consent_at IS NOT NULL
  ),
  CONSTRAINT operation_admissions_content_check CHECK (
    jsonb_typeof(config_content) = 'object'
    AND jsonb_typeof(actor_roles) = 'array'
  ),
  CONSTRAINT operation_admissions_provenance_check CHECK (
    length(provenance) BETWEEN 1 AND 100
  ),
  CONSTRAINT operation_admissions_sandbox_id_key UNIQUE (sandbox_id, id)
);

CREATE UNIQUE INDEX operation_admissions_idempotency_key
  ON nexus.operation_admissions (sandbox_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX operation_admissions_state_idx
  ON nexus.operation_admissions (sandbox_id, state, expires_at);
CREATE INDEX operation_admissions_owner_idx
  ON nexus.operation_admissions (sandbox_id, operation_kind, admitted_at DESC);

REVOKE ALL ON nexus.operation_admissions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON nexus.operation_admissions TO nexus_api;
GRANT SELECT, UPDATE ON nexus.operation_admissions TO nexus_worker;

ALTER TABLE nexus.workflow_runs
  ADD COLUMN admission_id uuid,
  ADD COLUMN execution_context jsonb;

-- Legacy runs had no explicit choice. Backfill them as replay with a visible
-- provenance marker; this never infers live consent for a live-looking row.
UPDATE nexus.workflow_runs
SET execution_context = jsonb_build_object(
  'admissionId', '00000000-0000-4000-8000-000000000000',
  'sandboxId', sandbox_id,
  'operationKind', CASE
    WHEN definition_name = 'supply-v1' THEN 'supply'
    WHEN definition_name = 'reconciliation-v1' THEN 'reconciliation'
    WHEN definition_name = 'customer-v1' THEN 'customer'
    ELSE 'supply'
  END,
  'mode', 'replay',
  'configRevisionId', NULL,
  'configRevision', 'replay-legacy-v1',
  'configHash', 'cf4ecc31ac0082c2c87f821740063514503156d6c451362c2b3480a64fc4b025',
  'configContent', '{}'::jsonb,
  'promptHashes', '[]'::jsonb,
  'priceIdentity', 'checked-in-replay-v1',
  'maxMicrousd', '0',
  'inputHash', ingress_hash,
  'provenance', 'legacy-unadmitted-replay',
  'admittedAt', created_at,
  'expiresAt', created_at
);

ALTER TABLE nexus.workflow_runs
  ADD CONSTRAINT workflow_runs_execution_context_check CHECK (
    execution_context IS NULL
    OR (
      jsonb_typeof(execution_context) = 'object'
      AND (execution_context->>'mode') IN ('replay','live')
      AND (execution_context->>'configHash') ~ '^[a-f0-9]{64}$'
    )
  ),
  ADD CONSTRAINT workflow_runs_admission_fk FOREIGN KEY (sandbox_id, admission_id)
    REFERENCES nexus.operation_admissions (sandbox_id, id);

ALTER TABLE nexus.model_calls
  ADD COLUMN admission_id uuid,
  ADD COLUMN operation_owner_kind text,
  ADD COLUMN operation_owner_id text,
  ADD CONSTRAINT model_calls_admission_fk FOREIGN KEY (sandbox_id, admission_id)
    REFERENCES nexus.operation_admissions (sandbox_id, id);

CREATE INDEX model_calls_owner_attempt_idx
  ON nexus.model_calls (sandbox_id, operation_owner_kind, operation_owner_id, created_at);

-- Centralize budget caps at the database boundary. Application code and direct
-- SQL cannot create an account above its owner-kind hard ceiling. Existing
-- oversized accounts are repaired without deleting used or uncertain charges;
-- an account whose consumed amount still exceeds the lowered cap is closed so
-- no new reservation can start.
CREATE OR REPLACE FUNCTION nexus.f83_budget_cap_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_ceiling bigint;
BEGIN
  v_ceiling := CASE NEW.owner_kind
    WHEN 'case' THEN 200000
    WHEN 'run' THEN 200000
    WHEN 'document' THEN 50000
    WHEN 'evaluation' THEN 5000000
    WHEN 'assistant' THEN 50000
    WHEN 'briefing' THEN 30000
    WHEN 'indexing' THEN 500000
    ELSE NULL
  END;
  IF v_ceiling IS NULL THEN
    RAISE EXCEPTION 'F83:BUDGET_KIND_UNKNOWN:unknown budget owner kind %', NEW.owner_kind;
  END IF;
  IF NEW.cap_microusd > v_ceiling THEN
    RAISE EXCEPTION 'F83:BUDGET_CAP_EXCEEDED:% cap exceeds the hard % ceiling',
      NEW.owner_kind, v_ceiling;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER budget_accounts_cap_guard
  BEFORE INSERT OR UPDATE OF cap_microusd, owner_kind ON nexus.budget_accounts
  FOR EACH ROW EXECUTE FUNCTION nexus.f83_budget_cap_guard();

UPDATE nexus.budget_accounts
SET cap_microusd = LEAST(
  cap_microusd,
  CASE owner_kind
    WHEN 'case' THEN 200000
    WHEN 'run' THEN 200000
    WHEN 'document' THEN 50000
    WHEN 'evaluation' THEN 5000000
    WHEN 'assistant' THEN 50000
    WHEN 'briefing' THEN 30000
    WHEN 'indexing' THEN 500000
    ELSE cap_microusd
  END
)
WHERE cap_microusd > CASE owner_kind
    WHEN 'case' THEN 200000
    WHEN 'run' THEN 200000
    WHEN 'document' THEN 50000
    WHEN 'evaluation' THEN 5000000
    WHEN 'assistant' THEN 50000
    WHEN 'briefing' THEN 30000
    WHEN 'indexing' THEN 500000
    ELSE cap_microusd
  END;

UPDATE nexus.budget_accounts
SET state = 'closed'
WHERE state = 'active' AND used_microusd + reserved_microusd > cap_microusd;
