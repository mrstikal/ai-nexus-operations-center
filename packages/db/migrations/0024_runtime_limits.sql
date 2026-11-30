-- F50 runtime workflow limit revisions. Content is immutable; lifecycle
-- metadata changes only through explicit activation/retirement. Workflow runs
-- resolve the active revision at schedule time and pin it, so an already
-- scheduled run is never rewritten by a later revision.

CREATE TABLE nexus.runtime_limit_revisions (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  revision text NOT NULL,
  config jsonb NOT NULL,
  config_hash text NOT NULL,
  status text NOT NULL DEFAULT 'candidate',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  activated_at timestamptz,
  retired_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  CONSTRAINT runtime_limit_revisions_revision_len CHECK (
    char_length(revision) BETWEEN 1 AND 100
  ),
  CONSTRAINT runtime_limit_revisions_hash_check CHECK (
    config_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT runtime_limit_revisions_status_check CHECK (
    status IN ('candidate', 'active', 'retired')
  ),
  CONSTRAINT runtime_limit_revisions_config_check CHECK (
    jsonb_typeof(config) = 'object'
  ),
  CONSTRAINT runtime_limit_revisions_version_check CHECK (version >= 1),
  CONSTRAINT runtime_limit_revisions_sandbox_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT runtime_limit_revisions_revision_key UNIQUE (sandbox_id, revision)
);

CREATE UNIQUE INDEX runtime_limit_revisions_active_key
  ON nexus.runtime_limit_revisions (sandbox_id)
  WHERE status = 'active';

CREATE INDEX runtime_limit_revisions_status_idx
  ON nexus.runtime_limit_revisions (sandbox_id, status, updated_at);

REVOKE ALL ON nexus.runtime_limit_revisions FROM PUBLIC;

-- The API owns the admin lifecycle for already-validated bounds; the content
-- of a revision is written once and never updated.
GRANT SELECT, INSERT ON nexus.runtime_limit_revisions TO nexus_api;
GRANT UPDATE (status, activated_at, retired_at, updated_at, version)
  ON nexus.runtime_limit_revisions TO nexus_api;
GRANT SELECT ON nexus.runtime_limit_revisions TO nexus_worker;
