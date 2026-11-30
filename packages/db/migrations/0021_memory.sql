CREATE TABLE nexus.memory_entries (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL REFERENCES nexus.sandboxes (id),
  case_id uuid NOT NULL,
  state text NOT NULL,
  current_revision_id uuid,
  review_due_at timestamptz,
  approved_at timestamptz,
  approved_by_id text,
  requested_by_id text,
  revoked_at timestamptz,
  revoked_reason text,
  version integer NOT NULL,
  idempotency_key uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT memory_entries_state_check CHECK (
    state IN ('candidate', 'approved', 'expired', 'revoked')
  ),
  CONSTRAINT memory_entries_version_check CHECK (
    version BETWEEN 1 AND 2147483647
  ),
  CONSTRAINT memory_entries_approved_check CHECK (
    state <> 'approved'
    OR (review_due_at IS NOT NULL AND approved_at IS NOT NULL AND approved_by_id IS NOT NULL)
  ),
  CONSTRAINT memory_entries_revoked_check CHECK (
    state <> 'revoked' OR revoked_at IS NOT NULL
  ),
  CONSTRAINT memory_entries_sandbox_case_key UNIQUE (sandbox_id, case_id),
  CONSTRAINT memory_entries_sandbox_id_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT memory_entries_case_fk FOREIGN KEY (sandbox_id, case_id)
    REFERENCES nexus.cases (sandbox_id, id)
);

CREATE INDEX memory_entries_sandbox_state_idx
  ON nexus.memory_entries (sandbox_id, state, review_due_at);

CREATE UNIQUE INDEX memory_entries_idempotency_key_key
  ON nexus.memory_entries (sandbox_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE nexus.memory_revisions (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  revision_number integer NOT NULL,
  summary text NOT NULL,
  applicability jsonb NOT NULL,
  outcome text NOT NULL,
  source_case_version integer NOT NULL,
  source_hash text NOT NULL,
  authored_by_kind text NOT NULL,
  authored_by_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT memory_revisions_revision_check CHECK (
    revision_number BETWEEN 1 AND 1000000
  ),
  CONSTRAINT memory_revisions_summary_check CHECK (
    char_length(summary) BETWEEN 1 AND 4000
  ),
  CONSTRAINT memory_revisions_outcome_check CHECK (
    outcome IN ('resolved', 'escalated', 'cancelled')
  ),
  CONSTRAINT memory_revisions_source_hash_check CHECK (
    source_hash ~ '^[a-f0-9]{64}$'
  ),
  CONSTRAINT memory_revisions_author_check CHECK (
    authored_by_kind IN ('human', 'system')
    AND char_length(authored_by_id) BETWEEN 1 AND 128
  ),
  CONSTRAINT memory_revisions_entry_revision_key UNIQUE (
    sandbox_id, entry_id, revision_number
  ),
  CONSTRAINT memory_revisions_sandbox_id_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT memory_revisions_entry_fk FOREIGN KEY (sandbox_id, entry_id)
    REFERENCES nexus.memory_entries (sandbox_id, id)
);

CREATE INDEX memory_revisions_entry_idx
  ON nexus.memory_revisions (sandbox_id, entry_id, revision_number);

CREATE TABLE nexus.memory_evidence (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  relation text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT memory_evidence_relation_check CHECK (
    relation IN ('case_evidence', 'projection')
  ),
  CONSTRAINT memory_evidence_revision_evidence_key UNIQUE (
    sandbox_id, revision_id, evidence_id
  ),
  CONSTRAINT memory_evidence_sandbox_id_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT memory_evidence_entry_fk FOREIGN KEY (sandbox_id, entry_id)
    REFERENCES nexus.memory_entries (sandbox_id, id),
  CONSTRAINT memory_evidence_revision_fk FOREIGN KEY (sandbox_id, revision_id)
    REFERENCES nexus.memory_revisions (sandbox_id, id),
  CONSTRAINT memory_evidence_evidence_fk FOREIGN KEY (sandbox_id, evidence_id)
    REFERENCES nexus.evidence (sandbox_id, id)
);

CREATE INDEX memory_evidence_entry_idx
  ON nexus.memory_evidence (sandbox_id, entry_id);

CREATE TABLE nexus.memory_feedback (
  id uuid PRIMARY KEY,
  sandbox_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  revision_id uuid NOT NULL,
  actor_id text NOT NULL,
  rating text NOT NULL,
  comment text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT memory_feedback_rating_check CHECK (
    rating IN ('helpful', 'not_helpful')
  ),
  CONSTRAINT memory_feedback_comment_check CHECK (
    comment IS NULL OR char_length(comment) BETWEEN 1 AND 500
  ),
  CONSTRAINT memory_feedback_actor_revision_key UNIQUE (
    sandbox_id, revision_id, actor_id
  ),
  CONSTRAINT memory_feedback_sandbox_id_id_key UNIQUE (sandbox_id, id),
  CONSTRAINT memory_feedback_entry_fk FOREIGN KEY (sandbox_id, entry_id)
    REFERENCES nexus.memory_entries (sandbox_id, id),
  CONSTRAINT memory_feedback_revision_fk FOREIGN KEY (sandbox_id, revision_id)
    REFERENCES nexus.memory_revisions (sandbox_id, id)
);

ALTER TABLE nexus.knowledge_documents
  DROP CONSTRAINT knowledge_documents_kind_check;
ALTER TABLE nexus.knowledge_documents
  ADD CONSTRAINT knowledge_documents_kind_check CHECK (
    kind IN ('policy', 'informational', 'memory')
  );

ALTER TABLE nexus.knowledge_documents
  DROP CONSTRAINT knowledge_documents_policy_check;
ALTER TABLE nexus.knowledge_documents
  ADD CONSTRAINT knowledge_documents_policy_check CHECK (
    (kind = 'policy' AND policy_id IS NOT NULL)
    OR (kind IN ('informational', 'memory') AND policy_id IS NULL)
  );

ALTER TABLE nexus.knowledge_documents
  DROP CONSTRAINT knowledge_documents_path_check;
ALTER TABLE nexus.knowledge_documents
  ADD CONSTRAINT knowledge_documents_path_check CHECK (
    source_path ~ '^(fixtures/(knowledge/[a-z0-9][a-z0-9._-]{0,99}|security/inject-policy)\.md|memory/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
  );

ALTER TABLE nexus.knowledge_versions
  DROP CONSTRAINT knowledge_versions_path_check;
ALTER TABLE nexus.knowledge_versions
  ADD CONSTRAINT knowledge_versions_path_check CHECK (
    source_path ~ '^(fixtures/(knowledge/[a-z0-9][a-z0-9._-]{0,99}|security/inject-policy)\.md|memory/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'
  );

ALTER TABLE nexus.knowledge_versions
  ADD COLUMN source_kind text NOT NULL DEFAULT 'canonical',
  ADD COLUMN memory_revision_id uuid;

ALTER TABLE nexus.knowledge_versions
  ADD CONSTRAINT knowledge_versions_source_kind_check CHECK (
    (source_kind = 'canonical' AND memory_revision_id IS NULL)
    OR (
      source_kind = 'memory_revision'
      AND memory_revision_id IS NOT NULL
      AND policy_bundle_version IS NULL
      AND policy_content_hash IS NULL
    )
  );

ALTER TABLE nexus.knowledge_versions
  ADD CONSTRAINT knowledge_versions_memory_revision_fk FOREIGN KEY (
    sandbox_id, memory_revision_id
  ) REFERENCES nexus.memory_revisions (sandbox_id, id);

CREATE INDEX knowledge_versions_memory_revision_idx
  ON nexus.knowledge_versions (sandbox_id, memory_revision_id);

REVOKE ALL ON
  nexus.memory_entries,
  nexus.memory_revisions,
  nexus.memory_evidence,
  nexus.memory_feedback
FROM PUBLIC;

GRANT SELECT, INSERT ON nexus.memory_entries TO nexus_api;
GRANT UPDATE (
  state, current_revision_id, review_due_at, approved_at, approved_by_id,
  revoked_at, revoked_reason, version, updated_at
) ON nexus.memory_entries TO nexus_api;

GRANT SELECT, INSERT ON
  nexus.memory_revisions,
  nexus.memory_evidence
TO nexus_api;

GRANT SELECT, INSERT, UPDATE ON nexus.memory_feedback TO nexus_api;

GRANT SELECT ON
  nexus.memory_entries,
  nexus.memory_revisions,
  nexus.memory_evidence,
  nexus.memory_feedback
TO nexus_worker;
