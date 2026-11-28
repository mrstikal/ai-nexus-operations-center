ALTER TABLE nexus.evidence DROP CONSTRAINT evidence_kind_check;
ALTER TABLE nexus.evidence ADD CONSTRAINT evidence_kind_check CHECK (
  kind IN (
    'enterprise_snapshot', 'document_page', 'policy_version',
    'knowledge_chunk', 'calculation', 'ai_recommendation', 'human_input',
    'historical_memory', 'reconciliation_report'
  )
);

GRANT UPDATE (status, wait_reason, resume_cause, version, updated_at)
  ON nexus.workflow_runs TO nexus_api;
GRANT UPDATE (status, wait_reason, resume_cause, version, updated_at)
  ON nexus.workflow_runs TO nexus_worker;

GRANT SELECT ON
  nexus.knowledge_documents,
  nexus.knowledge_versions,
  nexus.knowledge_chunks,
  nexus.knowledge_retrieval_state
TO nexus_worker;

GRANT INSERT ON nexus.policy_bundles, nexus.action_proposal_idempotency
  TO nexus_worker;
GRANT SELECT ON nexus.action_proposal_idempotency TO nexus_worker;
