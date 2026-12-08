-- F81 supported model lifecycle. The API role never receives direct INSERT or
-- lifecycle UPDATE on nexus.model_config_validations; it gains only read access
-- to attempt/signal history and one audited SECURITY DEFINER command that
-- enforces optimistic version/hash checks, immutable configuration identity,
-- atomic active replacement and idempotent operations. The worker keeps the
-- direct validation/attempt/signal writes it needs for preflight.

ALTER TABLE nexus.model_config_validations
  ADD COLUMN privacy_attested_config_hash text,
  ADD COLUMN activated_at timestamptz,
  ADD COLUMN retired_at timestamptz,
  ADD CONSTRAINT model_config_validations_attested_hash_check CHECK (
    privacy_attested_config_hash IS NULL
    OR privacy_attested_config_hash ~ '^[a-f0-9]{64}$'
  );

CREATE TABLE nexus.model_validation_attempts (
  id uuid PRIMARY KEY,
  validation_id uuid NOT NULL REFERENCES nexus.model_config_validations (id),
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  attempt integer NOT NULL,
  config_revision text NOT NULL,
  config_hash text NOT NULL,
  worker_id text NOT NULL,
  outcome text NOT NULL,
  key_configured boolean NOT NULL DEFAULT false,
  route_checks jsonb NOT NULL DEFAULT '[]'::jsonb,
  error_code text,
  error_message text,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  CONSTRAINT model_validation_attempts_number_check CHECK (attempt > 0),
  CONSTRAINT model_validation_attempts_outcome_check CHECK (
    outcome IN ('validating', 'ready', 'rejected', 'abandoned')
  ),
  CONSTRAINT model_validation_attempts_checks_check CHECK (jsonb_typeof(route_checks) = 'array'),
  CONSTRAINT model_validation_attempts_identity_key UNIQUE (validation_id, attempt)
);

CREATE INDEX model_validation_attempts_validation_idx
  ON nexus.model_validation_attempts (validation_id, started_at DESC);
CREATE INDEX model_validation_attempts_sandbox_idx
  ON nexus.model_validation_attempts (sandbox_id, started_at DESC);

REVOKE ALL ON nexus.model_validation_attempts FROM PUBLIC;
GRANT SELECT ON nexus.model_validation_attempts TO nexus_api;
GRANT SELECT, INSERT, UPDATE ON nexus.model_validation_attempts TO nexus_worker;

-- A non-secret worker-observed availability signal. The worker writes it; the
-- API reads it. It records only boolean key presence and revision identity, not
-- the key value or provider response content.
CREATE TABLE nexus.model_runtime_signals (
  sandbox_id uuid PRIMARY KEY REFERENCES nexus.sandboxes (id),
  worker_available boolean NOT NULL,
  key_configured boolean NOT NULL,
  live_ready boolean NOT NULL,
  config_revision text,
  config_hash text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  observed_at timestamptz NOT NULL,
  CONSTRAINT model_runtime_signals_hash_check CHECK (
    config_hash IS NULL OR config_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT model_runtime_signals_detail_check CHECK (jsonb_typeof(detail) = 'object')
);

REVOKE ALL ON nexus.model_runtime_signals FROM PUBLIC;
GRANT SELECT ON nexus.model_runtime_signals TO nexus_api;
GRANT SELECT, INSERT, UPDATE ON nexus.model_runtime_signals TO nexus_worker;

CREATE TABLE nexus.model_lifecycle_operations (
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  idempotency_key uuid NOT NULL,
  validation_id uuid NOT NULL REFERENCES nexus.model_config_validations (id),
  action text NOT NULL,
  expected_version integer NOT NULL,
  expected_config_hash text NOT NULL,
  actor_id text NOT NULL,
  source text,
  request_id text,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (sandbox_id, idempotency_key),
  CONSTRAINT model_lifecycle_operations_action_check CHECK (
    action IN ('attest', 'activate', 'retire', 'retry')
  ),
  CONSTRAINT model_lifecycle_operations_version_check CHECK (expected_version >= 0),
  CONSTRAINT model_lifecycle_operations_hash_check CHECK (
    expected_config_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT model_lifecycle_operations_result_check CHECK (jsonb_typeof(result) = 'object')
);

REVOKE ALL ON nexus.model_lifecycle_operations FROM PUBLIC;
GRANT SELECT ON nexus.model_lifecycle_operations TO nexus_api;

CREATE OR REPLACE FUNCTION nexus.f81_model_lifecycle_command(
  p_idempotency_key uuid,
  p_sandbox_id uuid,
  p_validation_id uuid,
  p_action text,
  p_expected_version integer,
  p_expected_config_hash text,
  p_actor_id text,
  p_source text,
  p_zdr_only boolean,
  p_request_id text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
DECLARE
  v_operation nexus.model_lifecycle_operations%ROWTYPE;
  v_row nexus.model_config_validations%ROWTYPE;
  v_result jsonb;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('attest', 'activate', 'retire', 'retry') THEN
    RAISE EXCEPTION 'F81:INVALID_ACTION:unsupported model lifecycle action';
  END IF;
  IF p_actor_id IS NULL OR btrim(p_actor_id) = '' THEN
    RAISE EXCEPTION 'F81:INVALID_ACTOR:a human administrator identity is required';
  END IF;
  IF p_expected_config_hash IS NULL OR p_expected_config_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'F81:CONFIG_MISMATCH:an immutable configuration hash is required';
  END IF;
  IF p_expected_version IS NULL OR p_expected_version < 0 THEN
    RAISE EXCEPTION 'F81:STALE:an expected row version is required';
  END IF;
  IF p_source IS NOT NULL AND char_length(p_source) > 500 THEN
    RAISE EXCEPTION 'F81:INVALID_SOURCE:the attestation source is too long';
  END IF;
  IF p_action = 'attest' AND p_zdr_only IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'F81:PRIVACY_NOT_ATTESTED:only a ZDR-only attestation is supported';
  END IF;
  IF p_action = 'attest' AND (p_source IS NULL OR btrim(p_source) = '') THEN
    RAISE EXCEPTION 'F81:INVALID_SOURCE:the attestation source is required';
  END IF;

  -- Serialize every lifecycle command for one sandbox. This makes concurrent
  -- activate/attest/retry/retire commands deterministic (one wins, stale
  -- versions fail) and closes the worker-claim versus admin-command race.
  PERFORM pg_advisory_xact_lock(hashtextextended('nexus.model_config:' || p_sandbox_id::text, 0));

  SELECT * INTO v_operation
  FROM nexus.model_lifecycle_operations
  WHERE sandbox_id = p_sandbox_id AND idempotency_key = p_idempotency_key
  FOR UPDATE;
  IF FOUND THEN
    IF v_operation.action <> p_action
       OR v_operation.validation_id <> p_validation_id
       OR v_operation.expected_version <> p_expected_version
       OR v_operation.expected_config_hash <> p_expected_config_hash
       OR v_operation.actor_id <> p_actor_id
       OR v_operation.source IS DISTINCT FROM p_source THEN
      RAISE EXCEPTION 'F81:IDEMPOTENCY_CONFLICT:the idempotency key was used for a different command';
    END IF;
    SELECT * INTO v_row FROM nexus.model_config_validations WHERE id = v_operation.validation_id;
    RETURN jsonb_build_object(
      'idempotent', true,
      'operation', v_operation.result || jsonb_build_object('idempotent', true),
      'validation', to_jsonb(v_row)
    );
  END IF;

  SELECT * INTO v_row
  FROM nexus.model_config_validations
  WHERE id = p_validation_id AND sandbox_id = p_sandbox_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'F81:VALIDATION_NOT_FOUND:the model configuration validation does not exist';
  END IF;
  IF v_row.config_hash <> p_expected_config_hash THEN
    RAISE EXCEPTION 'F81:CONFIG_MISMATCH:the immutable configuration content changed';
  END IF;
  IF v_row.version <> p_expected_version THEN
    RAISE EXCEPTION 'F81:STALE:the model configuration row changed since it was read';
  END IF;

  IF p_action = 'attest' THEN
    -- Attestation must not race the worker's version-guarded completion: while
    -- the worker is validating, a privacy attestation would bump the row
    -- version and silently discard the preflight result. The admin waits for
    -- the durable attempt outcome instead.
    IF v_row.status NOT IN ('candidate', 'ready', 'rejected') THEN
      RAISE EXCEPTION 'F81:INVALID_TRANSITION:the worker is validating this configuration; attest after the preflight finishes';
    END IF;
    UPDATE nexus.model_config_validations
    SET privacy_zdr_only = true,
        privacy_attested_at = clock_timestamp(),
        privacy_attested_by = p_actor_id,
        privacy_attestation_source = p_source,
        privacy_attested_config_hash = v_row.config_hash,
        version = version + 1,
        updated_at = clock_timestamp()
    WHERE id = v_row.id
    RETURNING * INTO v_row;
  ELSIF p_action = 'retry' THEN
    IF v_row.status NOT IN ('rejected', 'ready') THEN
      RAISE EXCEPTION 'F81:INVALID_TRANSITION:only a rejected or ready configuration can be retried';
    END IF;
    UPDATE nexus.model_config_validations
    SET status = 'candidate',
        key_configured = false,
        route_checks = '[]'::jsonb,
        expires_at = NULL,
        validated_at = NULL,
        version = version + 1,
        updated_at = clock_timestamp()
    WHERE id = v_row.id
    RETURNING * INTO v_row;
  ELSIF p_action = 'activate' THEN
    IF v_row.status <> 'ready' THEN
      RAISE EXCEPTION 'F81:INVALID_TRANSITION:only a ready configuration can be activated';
    END IF;
    IF v_row.privacy_zdr_only IS DISTINCT FROM true
       OR v_row.privacy_attested_config_hash IS DISTINCT FROM v_row.config_hash THEN
      RAISE EXCEPTION 'F81:PRIVACY_NOT_ATTESTED:the immutable configuration is not privacy-attested';
    END IF;
    IF v_row.key_configured IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'F81:KEY_REQUIRED:the worker has not reported a configured provider key';
    END IF;
    IF v_row.expires_at IS NOT NULL AND v_row.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'F81:VALIDATION_EXPIRED:the preflight has expired';
    END IF;
    -- Atomic replacement: the previous active row is retired in the same
    -- transaction as the new activation. Run pins are never rewritten.
    UPDATE nexus.model_config_validations
    SET status = 'retired',
        retired_at = clock_timestamp(),
        version = version + 1,
        updated_at = clock_timestamp()
    WHERE sandbox_id = p_sandbox_id AND status = 'active' AND id <> v_row.id;
    UPDATE nexus.model_config_validations
    SET status = 'active',
        activated_at = clock_timestamp(),
        version = version + 1,
        updated_at = clock_timestamp()
    WHERE id = v_row.id
    RETURNING * INTO v_row;
  ELSE
    IF v_row.status <> 'active' THEN
      RAISE EXCEPTION 'F81:INVALID_TRANSITION:only the active configuration can be retired';
    END IF;
    UPDATE nexus.model_config_validations
    SET status = 'retired',
        retired_at = clock_timestamp(),
        version = version + 1,
        updated_at = clock_timestamp()
    WHERE id = v_row.id
    RETURNING * INTO v_row;
  END IF;

  v_result := jsonb_build_object(
    'action', p_action,
    'status', v_row.status,
    'version', v_row.version,
    'appliedAt', clock_timestamp(),
    'idempotent', false
  );

  INSERT INTO nexus.model_lifecycle_operations (
    sandbox_id, idempotency_key, validation_id, action, expected_version,
    expected_config_hash, actor_id, source, request_id, result, created_at
  ) VALUES (
    p_sandbox_id, p_idempotency_key, p_validation_id, p_action, p_expected_version,
    p_expected_config_hash, p_actor_id, p_source, p_request_id, v_result, clock_timestamp()
  );

  RETURN jsonb_build_object(
    'idempotent', false,
    'operation', v_result,
    'validation', to_jsonb(v_row)
  );
END;
$$;

REVOKE ALL ON FUNCTION nexus.f81_model_lifecycle_command(
  uuid, uuid, uuid, text, integer, text, text, text, boolean, text
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION nexus.f81_model_lifecycle_command(
  uuid, uuid, uuid, text, integer, text, text, text, boolean, text
) TO nexus_api;
