-- F50 administrative model revisions. The API role receives no direct INSERT
-- and no UPDATE of the lifecycle, key, route-check or expiry columns on
-- nexus.model_config_validations; it retains only the column-scoped UPDATE for
-- the explicit privacy attestation granted in migration 0019. A narrow
-- SECURITY DEFINER function stores an immutable candidate with fixed safe
-- columns, so the F25 boundary (worker-owned preflight, key presence, route
-- checks, expiry and lifecycle) stays enforced at the table privilege level.

CREATE OR REPLACE FUNCTION nexus.f50_store_model_candidate(
  p_id uuid,
  p_sandbox_id uuid,
  p_config_revision text,
  p_config_hash text,
  p_mode text,
  p_config_content jsonb,
  p_route_checks jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
BEGIN
  IF p_mode NOT IN ('replay', 'live') THEN
    RAISE EXCEPTION 'invalid model candidate mode';
  END IF;
  IF p_config_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'invalid model candidate hash';
  END IF;
  IF char_length(p_config_revision) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid model candidate revision';
  END IF;
  IF jsonb_typeof(p_config_content) <> 'object' THEN
    RAISE EXCEPTION 'invalid model candidate content';
  END IF;
  IF jsonb_typeof(p_route_checks) <> 'array' THEN
    RAISE EXCEPTION 'invalid model candidate route checks';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM nexus.sandboxes WHERE id = p_sandbox_id) THEN
    RAISE EXCEPTION 'unknown model candidate sandbox';
  END IF;
  INSERT INTO nexus.model_config_validations (
    id, sandbox_id, config_revision, config_hash, mode, status, key_configured,
    config_content, route_checks, privacy_zdr_only, privacy_attested_at,
    privacy_attested_by, privacy_attestation_source, expires_at, validated_at,
    created_at, updated_at, version
  ) VALUES (
    p_id, p_sandbox_id, p_config_revision, p_config_hash, p_mode, 'candidate', false,
    p_config_content, p_route_checks, false, NULL,
    NULL, NULL, NULL, NULL,
    clock_timestamp(), clock_timestamp(), 1
  )
  ON CONFLICT (sandbox_id, config_revision, config_hash) DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION nexus.f50_store_model_candidate(
  uuid, uuid, text, text, text, jsonb, jsonb
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION nexus.f50_store_model_candidate(
  uuid, uuid, text, text, text, jsonb, jsonb
) TO nexus_api;
