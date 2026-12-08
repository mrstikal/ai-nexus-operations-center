'use client';

import { useState } from 'react';
import type { KnowledgeSearchResponse } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { KnowledgeRequestError, searchKnowledge } from './api';

export interface KnowledgeSearchProps {
  readonly canSearch: boolean;
  readonly focusVersionId?: string | null;
}

function headingLabel(headingPath: readonly string[]): string {
  return headingPath.length === 0 ? 'Document root' : headingPath.join(' / ');
}

export function KnowledgeSearch({ canSearch, focusVersionId = null }: KnowledgeSearchProps) {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<KnowledgeSearchResponse | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(): Promise<void> {
    if (pending || query.trim() === '') {
      return;
    }
    setPending(true);
    setError(null);
    try {
      setResult(await searchKnowledge({ query: query.trim(), limit: 6 }));
    } catch (caught) {
      setError(
        caught instanceof KnowledgeRequestError
          ? caught.message
          : 'The knowledge search could not reach the server.',
      );
    } finally {
      setPending(false);
    }
  }

  if (!canSearch) {
    return (
      <Feedback variant="read-only" title="Search requires the operator role" testId="knowledge-search-readonly">
        The catalog and source metadata are readable, but scoped knowledge search requires the
        operator role. The server enforces the same boundary.
      </Feedback>
    );
  }

  return (
    <section className="nexus-panel" aria-labelledby="knowledge-search-heading" data-testid="knowledge-search">
      <div className="nexus-panel__header">
        <h2 id="knowledge-search-heading">Scoped knowledge search</h2>
        {result !== null ? (
          <StatusBadge tone={result.mode === 'hybrid' ? 'success' : 'info'}>
            <span data-testid="knowledge-search-mode">{result.mode}</span>
          </StatusBadge>
        ) : null}
      </div>
      <label className="nexus-field__label" htmlFor="knowledge-query">
        Search the published knowledge in this sandbox
      </label>
      <textarea
        className="nexus-field__input nexus-field__input--textarea"
        data-testid="knowledge-query"
        id="knowledge-query"
        maxLength={500}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="For example: supplier delay policy"
        rows={2}
        value={query}
      />
      <div className="nexus-form-actions">
        <button
          className="nexus-button nexus-button--primary"
          data-testid="knowledge-search-submit"
          disabled={pending || query.trim() === ''}
          onClick={() => {
            void submit();
          }}
          type="button"
        >
          {pending ? 'Searching…' : 'Search published knowledge'}
        </button>
      </div>
      <p className="nexus-hint" data-testid="knowledge-index-status">
        {result === null
          ? 'Retrieval index status is reported by the server on each search. Rebuild/embedding is an explicit admitted indexing batch; this browser never starts one.'
          : result.mode === 'hybrid'
            ? 'Hybrid retrieval is active under the committed generation. A missing, mismatched or failed embedding generation must fall back to lexical rather than mix spaces.'
            : `Lexical fallback is active. ${result.fallbackReason === undefined || result.fallbackReason === null ? 'Hybrid requires an active matching embedding generation and an admitted query embedding.' : `Reason: ${result.fallbackReason}.`} An ordinary lexical search never spends inference money.`}
      </p>
      {error !== null ? (
        <Feedback variant="error" title="Search failed" testId="knowledge-search-error">
          {error}
        </Feedback>
      ) : null}
      {result !== null && result.noEvidence ? (
        <Feedback variant="empty" title="No published evidence" testId="knowledge-search-empty">
          No published, current source matched this query. Historical, draft, superseded, withdrawn
          and cross-sandbox chunks are excluded rather than cited.
        </Feedback>
      ) : null}
      {result !== null && !result.noEvidence ? (
        <ol className="nexus-stack" data-testid="knowledge-results">
          {result.chunks.map((chunk) => (
            <li key={chunk.id} className="nexus-panel nexus-panel--nested" data-testid="knowledge-result">
              <div className="nexus-panel__header">
                <h3>{headingLabel(chunk.locator.headingPath)}</h3>
                <div className="nexus-inline-status">
                  {focusVersionId !== null && chunk.documentVersionId === focusVersionId ? (
                    <StatusBadge tone="info">This document</StatusBadge>
                  ) : null}
                  <span className="nexus-hint">score {chunk.score.toFixed(4)}</span>
                </div>
              </div>
              <p className="nexus-knowledge-chunk">{chunk.text}</p>
              <dl className="nexus-detail-list">
                <div>
                  <dt>Source</dt>
                  <dd>
                    <code data-testid="knowledge-result-source">{chunk.locator.sourcePath}</code>{' '}
                    · code points {chunk.locator.startOffset}–{chunk.locator.endOffset}
                  </dd>
                </div>
                <div>
                  <dt>Evidence</dt>
                  <dd>
                    <code>{chunk.evidenceId}</code>
                  </dd>
                </div>
                {chunk.policyBundleVersion === null ? null : (
                  <div>
                    <dt>Policy bundle</dt>
                    <dd>{chunk.policyBundleVersion}</dd>
                  </div>
                )}
              </dl>
            </li>
          ))}
        </ol>
      ) : null}
      <p className="nexus-hint">
        Model/UI text is not knowledge. Only a published, hash-verified source can supply this
        evidence; thresholds and executable rules still come from the compiled policy bundle.
      </p>
    </section>
  );
}
