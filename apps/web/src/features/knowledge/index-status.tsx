'use client';

import { useCallback, useEffect, useState } from 'react';
import type {
  KnowledgeIndexGeneration,
  KnowledgeIndexStatus,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { KnowledgeRequestError, fetchKnowledgeIndexStatus } from './api';

function generationLabel(
  entry: KnowledgeIndexGeneration | null,
  label: string,
): string {
  if (entry === null) {
    return `${label}: none`;
  }
  return `${label}: generation ${entry.generation} · ${entry.embeddedChunks} of ${entry.publishedChunks} published chunks embedded · ${entry.identity.space}/${entry.identity.model} (${entry.identity.dimensions})`;
}

/**
 * Real read-only index/rebuild status from the server. It reports the committed
 * retrieval generation, the active and building embedding generations with
 * their identity and embedded/published counts, and whether the composed search
 * path is lexical or hybrid. It never starts, retries or activates a rebuild.
 */
export function KnowledgeIndexPanel() {
  const [status, setStatus] = useState<KnowledgeIndexStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setStatus(await fetchKnowledgeIndexStatus());
    } catch (caught) {
      setError(
        caught instanceof KnowledgeRequestError
          ? caught.message
          : 'The knowledge index status could not be loaded.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (error !== null) {
    return (
      <Feedback variant="error" title="Index status unavailable" testId="knowledge-index-error">
        {error}
      </Feedback>
    );
  }
  if (loading || status === null) {
    return (
      <Feedback variant="loading" title="Reading index status" testId="knowledge-index-loading">
        Reading active/building generations and the composed search mode.
      </Feedback>
    );
  }

  const buildingIncomplete =
    status.building !== null &&
    status.building.embeddedChunks < status.building.publishedChunks;
  return (
    <section className="nexus-panel" aria-labelledby="knowledge-index-heading" data-testid="knowledge-index-panel">
      <div className="nexus-panel__header">
        <h2 id="knowledge-index-heading">Index and rebuild status</h2>
        <div className="nexus-inline-status">
          <StatusBadge tone={status.searchMode === 'hybrid' ? 'success' : 'info'}>
            <span data-testid="knowledge-index-mode">{status.searchMode}</span>
          </StatusBadge>
          <StatusBadge tone="neutral">
            generation{' '}
            {status.retrievalGeneration === null ? 'none' : status.retrievalGeneration}
          </StatusBadge>
        </div>
      </div>
      <dl className="nexus-detail-list">
        <div>
          <dt>Search composition</dt>
          <dd data-testid="knowledge-index-composition">
            {status.searchMode === 'hybrid'
              ? 'Hybrid (FTS + vector RRF) under the committed generation.'
              : 'Lexical fallback. Hybrid requires an active matching embedding generation; a missing, mismatched or failed generation must not mix spaces.'}
          </dd>
        </div>
        <div>
          <dt>Active generation</dt>
          <dd data-testid="knowledge-index-active">
            {generationLabel(status.active, 'Active')}
          </dd>
        </div>
        <div>
          <dt>Building generation</dt>
          <dd data-testid="knowledge-index-building">
            {generationLabel(status.building, 'Building')}
          </dd>
        </div>
        <div>
          <dt>Rebuild state</dt>
          <dd data-testid="knowledge-index-building-state">
            {status.building === null
              ? 'No rebuild is building. The active generation (or lexical fallback) serves search.'
              : buildingIncomplete
                ? 'Incomplete · not activated. An embedding failure or stall leaves this generation unactivated; search continues on the active/lexical index.'
                : 'Fully embedded · activation happens inside the admitted indexing batch job.'}
          </dd>
        </div>
      </dl>
      <p className="nexus-hint">
        This page never starts or retries embeddings and never moves the active pointer. Embedding
        batches and activation belong to the background F27 job; the committed retrieval generation is
        what retrieval correctness rechecks.
      </p>
      <div className="nexus-form-actions">
        <button
          className="nexus-button nexus-button--quiet"
          data-testid="knowledge-index-refresh"
          disabled={loading}
          onClick={() => {
            void load();
          }}
          type="button"
        >
          Refresh status
        </button>
      </div>
    </section>
  );
}
