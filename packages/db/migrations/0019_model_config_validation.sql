CREATE TABLE nexus.model_config_validations (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  config_revision text NOT NULL,
  config_hash text NOT NULL,
  mode text NOT NULL,
  status text NOT NULL,
  key_configured boolean NOT NULL DEFAULT false,
  config_content jsonb NOT NULL,
  route_checks jsonb NOT NULL,
  privacy_zdr_only boolean NOT NULL DEFAULT false,
  privacy_attested_at timestamptz,
  privacy_attested_by text,
  privacy_attestation_source text,
  expires_at timestamptz,
  validated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT model_config_validations_revision_len CHECK (char_length(config_revision) BETWEEN 1 AND 100),
  CONSTRAINT model_config_validations_hash_check CHECK (config_hash ~ '^[a-f0-9]{64}$'),
  CONSTRAINT model_config_validations_mode_check CHECK (mode IN ('replay', 'live')),
  CONSTRAINT model_config_validations_status_check CHECK (
    status IN ('candidate', 'validating', 'ready', 'rejected', 'active', 'retired')
  ),
  CONSTRAINT model_config_validations_content_check CHECK (jsonb_typeof(config_content) = 'object'),
  CONSTRAINT model_config_validations_checks_check CHECK (jsonb_typeof(route_checks) = 'array'),
  CONSTRAINT model_config_validations_attestation_check CHECK (
    privacy_zdr_only = false OR privacy_attested_at IS NOT NULL
  ),
  CONSTRAINT model_config_validations_identity_key UNIQUE (sandbox_id, config_revision, config_hash)
);

CREATE UNIQUE INDEX model_config_validations_active_key
  ON nexus.model_config_validations (sandbox_id)
  WHERE status = 'active';

CREATE INDEX model_config_validations_status_idx
  ON nexus.model_config_validations (sandbox_id, status, updated_at);

REVOKE ALL ON nexus.model_config_validations FROM PUBLIC;

-- The worker owns validation: it is the only component with the model key, so
-- it records whether a key was configured and writes the lifecycle/route checks.
-- The API may read the status for the runtime badge and record an explicit admin
-- privacy attestation, but it cannot create a validation or change its lifecycle,
-- and it never receives or reads a model key.
GRANT SELECT, INSERT ON nexus.model_config_validations TO nexus_worker;
GRANT UPDATE (
  status,
  key_configured,
  route_checks,
  privacy_zdr_only,
  privacy_attested_at,
  privacy_attested_by,
  privacy_attestation_source,
  expires_at,
  validated_at,
  updated_at,
  version
) ON nexus.model_config_validations TO nexus_worker;
GRANT SELECT ON nexus.model_config_validations TO nexus_api;
GRANT UPDATE (
  privacy_zdr_only,
  privacy_attested_at,
  privacy_attested_by,
  privacy_attestation_source,
  updated_at,
  version
) ON nexus.model_config_validations TO nexus_api;
