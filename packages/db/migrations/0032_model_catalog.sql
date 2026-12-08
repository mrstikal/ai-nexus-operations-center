-- F82 refreshable model catalogs and per-route provider constraints.
--
-- A reviewed pricing/catalog snapshot is explicit free setup maintenance: the
-- admin imports bounded metadata and prices, and no inference is performed.
-- The API may store an import and read snapshots; the worker reads them to
-- preflight a candidate and records the exact catalog identity on the
-- validation row. Old execution identities are unaffected because revisions
-- remain immutable and runs keep their pinned configuration.

CREATE TABLE nexus.model_catalog_snapshots (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  revision text NOT NULL,
  content_hash text NOT NULL,
  checked_at date NOT NULL,
  expires_at date NOT NULL,
  provider_constraints jsonb NOT NULL,
  payload jsonb NOT NULL,
  source text NOT NULL,
  imported_by text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT model_catalog_snapshots_revision_check CHECK (
    length(revision) BETWEEN 1 AND 100
  ),
  CONSTRAINT model_catalog_snapshots_hash_check CHECK (
    content_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT model_catalog_snapshots_dates_check CHECK (
    expires_at >= checked_at
    AND expires_at <= checked_at + 366
  ),
  CONSTRAINT model_catalog_snapshots_providers_check CHECK (
    jsonb_typeof(provider_constraints) = 'array'
    AND jsonb_array_length(provider_constraints) BETWEEN 1 AND 5
  ),
  CONSTRAINT model_catalog_snapshots_payload_check CHECK (
    jsonb_typeof(payload) = 'object'
    AND pg_column_size(payload) <= 262144
  ),
  CONSTRAINT model_catalog_snapshots_source_check CHECK (
    source IN ('admin-import')
  ),
  CONSTRAINT model_catalog_snapshots_identity_key UNIQUE (
    sandbox_id,
    content_hash
  ),
  CONSTRAINT model_catalog_snapshots_revision_key UNIQUE (
    sandbox_id,
    revision
  )
);

CREATE INDEX model_catalog_snapshots_latest_idx
  ON nexus.model_catalog_snapshots (sandbox_id, imported_at DESC, id DESC);

REVOKE ALL ON nexus.model_catalog_snapshots FROM PUBLIC;
GRANT SELECT, INSERT ON nexus.model_catalog_snapshots TO nexus_api;
GRANT SELECT ON nexus.model_catalog_snapshots TO nexus_worker;

ALTER TABLE nexus.model_config_validations
  ADD COLUMN catalog_revision text,
  ADD COLUMN catalog_hash text,
  ADD COLUMN catalog_checked_at date,
  ADD CONSTRAINT model_config_validations_catalog_check CHECK (
    (catalog_revision IS NULL) = (catalog_hash IS NULL)
    AND (catalog_hash IS NULL OR catalog_hash ~ '^[a-f0-9]{64}$')
  );

-- The worker records which reviewed catalog snapshot (or the checked-in
-- default) produced a preflight result, so validation stays pinned to metadata.
GRANT UPDATE (
  catalog_revision,
  catalog_hash,
  catalog_checked_at
) ON nexus.model_config_validations TO nexus_worker;
