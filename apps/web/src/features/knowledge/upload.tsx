'use client';

import { useState } from 'react';
import type { KnowledgeIngestKind } from '@nexus/contracts';
import { Feedback, SelectField, TextField } from '@nexus/ui';
import { KnowledgeRequestError, ingestKnowledge } from './api';

interface SourceOption {
  readonly path: string;
  readonly label: string;
  readonly suggestedKind: KnowledgeIngestKind;
}

export const REGISTERED_KNOWLEDGE_SOURCES: readonly SourceOption[] = [
  {
    path: 'fixtures/knowledge/northstar-v1.md',
    label: 'Northstar v1 canonical policy text',
    suggestedKind: 'policy',
  },
  {
    path: 'fixtures/knowledge/support-guide.md',
    label: 'Northstar support guide (informational)',
    suggestedKind: 'informational',
  },
  {
    path: 'fixtures/security/inject-policy.md',
    label: 'Untrusted injection fixture (must not become policy)',
    suggestedKind: 'policy',
  },
];

const DEFAULT_POLICY_ID = 'northstar-v1';

export interface KnowledgeUploadProps {
  readonly onIngested: (documentId: string, notice: string) => void;
}

export function KnowledgeUpload({ onIngested }: KnowledgeUploadProps) {
  const [kind, setKind] = useState<KnowledgeIngestKind>('informational');
  const [path, setPath] = useState<string>(REGISTERED_KNOWLEDGE_SOURCES[1]?.path ?? '');
  const [policyId, setPolicyId] = useState(DEFAULT_POLICY_ID);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (): Promise<void> => {
    if (pending) {
      return;
    }
    if (kind === 'policy' && policyId.trim() === '') {
      setError('A policy document requires the canonical policy identifier.');
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = await ingestKnowledge({
        kind,
        path,
        ...(kind === 'policy' ? { policyId: policyId.trim() } : {}),
      });
      const version = result.document.latestVersion;
      const notice = result.deduplicated
        ? 'Identical bytes already had a version; the existing draft/published version was returned without a duplicate.'
        : `Parsed a new draft version ${version === null ? '' : String(version.versionNo)} (${version === null ? 0 : version.chunkCount} chunk(s)). Review the metadata, then publish.`;
      onIngested(result.document.id, notice);
    } catch (caught) {
      setError(
        caught instanceof KnowledgeRequestError
          ? caught.message
          : 'The knowledge source could not be ingested.',
      );
    } finally {
      setPending(false);
    }
  }

  return (    <section className="nexus-panel" aria-labelledby="knowledge-ingest-heading" data-testid="knowledge-ingest">
      <div className="nexus-panel__header">
        <h2 id="knowledge-ingest-heading">Register a reviewed source</h2>
        <span className="nexus-hint">Registered fixture paths only</span>
      </div>
      <p className="nexus-hint">
        The browser cannot upload arbitrary bytes or edit a policy. Ingestion reads a reviewed
        repository markdown file, parses deterministic heading chunks and stores an immutable draft
        version. Policy publishing requires the exact canonical bundle hash.
      </p>
      <div className="nexus-form-grid">
        <SelectField
          id="knowledge-ingest-kind"
          label="Document kind"
          onChange={(value) => setKind(value as KnowledgeIngestKind)}
          options={[
            { value: 'informational', label: 'Informational (never executable)' },
            { value: 'policy', label: 'Policy source (canonical hash required)' },
          ]}
          required
          testId="knowledge-ingest-kind"
          value={kind}
        />
        <SelectField
          id="knowledge-ingest-path"
          label="Reviewed source path"
          onChange={(value) => {
            setPath(value);
            const option = REGISTERED_KNOWLEDGE_SOURCES.find(
              (candidate) => candidate.path === value,
            );
            if (option) {
              setKind(option.suggestedKind);
            }
          }}
          options={REGISTERED_KNOWLEDGE_SOURCES.map((option) => ({
            value: option.path,
            label: option.label,
          }))}
          required
          testId="knowledge-ingest-path"
          value={path}
        />
        {kind === 'policy' ? (
          <TextField
            id="knowledge-ingest-policy"
            label="Policy identifier"
            onChange={setPolicyId}
            hint="Only the canonical northstar-v1 bundle is executable in this build."
            maxLength={64}
            required
            testId="knowledge-ingest-policy"
            value={policyId}
          />
        ) : null}
      </div>
      <div className="nexus-form-actions">
        <button
          className="nexus-button nexus-button--primary"
          data-testid="knowledge-ingest-submit"
          disabled={pending}
          onClick={() => {
            void submit();
          }}
          type="button"
        >
          {pending ? 'Parsing…' : 'Parse and create draft'}
        </button>
      </div>
      {error !== null ? (
        <Feedback variant="error" title="Source not ingested" testId="knowledge-ingest-error">
          {error}
        </Feedback>
      ) : null}
    </section>
  );
}
