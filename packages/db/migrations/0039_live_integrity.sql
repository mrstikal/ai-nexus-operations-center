-- F83/F86 live integrity: one root workflow run per admission, linked child
-- inheritance fencing, and one durable job per standalone admission.
--
-- A linked child inherits its parent's persisted execution context and spends
-- inside the parent envelope, so it is not a new root authorization. Every
-- other run creation binds its admission exactly once.

ALTER TABLE nexus.operation_admissions
  ADD COLUMN consumed_at timestamptz,
  ADD COLUMN owner_case_id uuid;

ALTER TABLE nexus.workflow_runs
  ADD COLUMN parent_run_id uuid,
  ADD CONSTRAINT workflow_runs_parent_run_fk
    FOREIGN KEY (sandbox_id, parent_run_id)
    REFERENCES nexus.workflow_runs (sandbox_id, id);

CREATE UNIQUE INDEX workflow_runs_root_admission_key
  ON nexus.workflow_runs (sandbox_id, admission_id)
  WHERE admission_id IS NOT NULL
    AND coalesce(execution_context->>'provenance', '') NOT LIKE 'linked-child-inherited%';

CREATE UNIQUE INDEX structured_extraction_jobs_admission_key
  ON nexus.structured_extraction_jobs (sandbox_id, admission_id);

CREATE UNIQUE INDEX knowledge_index_batches_admission_key
  ON nexus.knowledge_index_batches (sandbox_id, admission_id);

CREATE UNIQUE INDEX knowledge_query_jobs_admission_key
  ON nexus.knowledge_query_jobs (sandbox_id, admission_id);
