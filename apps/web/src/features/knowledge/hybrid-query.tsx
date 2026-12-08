'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  knowledgeQueryAdmissionParts,
  type KnowledgeQueryJob,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import {
  KnowledgeRequestError,
  createKnowledgeQueryJob,
  fetchKnowledgeQueryJob,
} from './api';
import {
  ExecutionAdmissionControls,
  type ExecutionLaunchInput,
} from '../execution/controls';

export interface KnowledgeHybridQueryProps {
  readonly canSearch: boolean;
}

const POLLABLE = new Set(['queued', 'running']);

function headingLabel(headingPath: readonly string[]): string {
  return headingPath.length === 0 ? 'Document root' : headingPath.join(' / ');
}

/**
 * Admitted hybrid query. The ordinary lexical search above stays free; this
 * path only queues a paid query embedding job after an explicit indexing
 * admission (mode, maximum and consent), and never charges it invisibly.
 */
export function KnowledgeHybridQuery({ canSearch }: KnowledgeHybridQueryProps) {
  const [query, setQuery] = useState('');
  const [job, setJob] = useState<KnowledgeQueryJob | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (jobId: string, signal?: AbortSignal) => {
    try {
      const current = await fetchKnowledgeQueryJob(jobId);
      if (signal?.aborted !== true) {
        setJob(current);
      }
    } catch {
      // The panel keeps the last observed state when a poll is interrupted.
    }
  }, []);

  useEffect(() => {
    if (job === null || !POLLABLE.has(job.state)) {
      return;
    }
    const timer = setInterval(() => {
      void load(job.id);
    }, 1_500);
    return () => clearInterval(timer);
  }, [job, load]);

  async function start(input: ExecutionLaunchInput): Promise<void> {
    setError(null);
    setNotice(null);
    try {
      const created = await createKnowledgeQueryJob({
        admissionId: input.admissionId,
        query: query.trim(),
        limit: 6,
      });
      setJob(created);
      setNotice(
        `Hybrid query ${created.id} is queued in ${created.mode} mode; the worker resolves the pinned embedding model.`,
      );
    } catch (caught) {
      setError(
        caught instanceof KnowledgeRequestError
          ? caught.message
          : 'The hybrid query was not queued.',
      );
    }
  }

  if (!canSearch) {
    return (
      <Feedback
        variant="read-only"
        title="Admitted hybrid search requires the operator role"
        testId="knowledge-hybrid-readonly"
      >
        The free lexical search remains available to the catalog audience. A paid query embedding
        requires an operator identity and an explicit admission.
      </Feedback>
    );
  }

  const result = job?.result ?? null;
  return (
    <section
      className="nexus-panel"
      aria-labelledby="knowledge-hybrid-heading"
      data-testid="knowledge-hybrid-query"
    >
      <div className="nexus-panel__header">
        <h2 id="knowledge-hybrid-heading">Admitted hybrid query</h2>
        <div className="nexus-inline-status">
          <StatusBadge tone="info">
            <span data-testid="knowledge-hybrid-state">{job?.state ?? 'Not requested'}</span>
          </StatusBadge>
          {result === null ? null : (
            <StatusBadge tone={result.mode === 'hybrid' ? 'success' : 'neutral'}>
              <span data-testid="knowledge-hybrid-mode">{result.mode}</span>
            </StatusBadge>
          )}
        </div>
      </div>
      <p className="nexus-hint">
        The lexical search above never embeds and never spends. This panel queues a paid query
        embedding only after the Replay/Live preview, caller-lowered maximum and live consent; the
        result reports the mode actually returned and any honest lexical fallback reason.
      </p>
      <label className="nexus-field__label" htmlFor="knowledge-hybrid-query-input">
        Query for the admitted hybrid retrieval
      </label>
      <textarea
        className="nexus-field__input nexus-field__input--textarea"
        data-testid="knowledge-hybrid-query-input"
        id="knowledge-hybrid-query-input"
        maxLength={500}
        onChange={(event) => setQuery(event.target.value)}
        rows={2}
        value={query}
      />
      <ExecutionAdmissionControls
        defaultMaxMicrousd="50000"
        disabled={!canSearch || query.trim() === ''}
        inputParts={knowledgeQueryAdmissionParts({ query: query.trim() })}
        launchTestId="knowledge-hybrid-query-start"
        onLaunch={(input: ExecutionLaunchInput) => start(input)}
        operationKind="indexing"
        pending={job !== null && POLLABLE.has(job.state)}
        requiredCapabilities={[
          'An active embedding generation matching the pinned query model',
          'A bounded indexing budget account owned by this query job',
          'Published source and sandbox filters applied inside retrieval',
          'Lexical fallback with a disclosed reason when embedding is unavailable',
        ]}
      />
      {notice !== null ? (
        <Feedback variant="notice" title="Hybrid query" testId="knowledge-hybrid-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Hybrid query was not queued" testId="knowledge-hybrid-error">
          {error}
        </Feedback>
      ) : null}
      {job?.state === 'failed' ? (
        <Feedback variant="error" title="Hybrid query failed" testId="knowledge-hybrid-failed">
          {job.errorClass ?? 'The worker reported a failure without a class.'}
        </Feedback>
      ) : null}
      {result !== null ? (
        <>
          <p className="nexus-hint" data-testid="knowledge-hybrid-fallback">
            {result.mode === 'hybrid'
              ? 'Hybrid retrieval (FTS + vector RRF) under the committed generation.'
              : `Lexical fallback: ${result.fallbackReason ?? 'the query embedding was not used'}.`}
          </p>
          {result.noEvidence ? (
            <Feedback variant="empty" title="No published evidence" testId="knowledge-hybrid-empty">
              No published, current source matched this query.
            </Feedback>
          ) : (
            <ol className="nexus-stack" data-testid="knowledge-hybrid-results">
              {result.chunks.map((chunk) => (
                <li
                  key={chunk.id}
                  className="nexus-panel nexus-panel--nested"
                  data-testid="knowledge-hybrid-result"
                >
                  <div className="nexus-panel__header">
                    <h3>{headingLabel(chunk.locator.headingPath)}</h3>
                    <span className="nexus-hint">{chunk.score.toFixed(4)}</span>
                  </div>
                  <p className="nexus-knowledge-chunk">{chunk.text}</p>
                  <p className="nexus-hint">
                    <code data-testid="knowledge-hybrid-source">{chunk.locator.sourcePath}</code>{' '}
                    · code points {chunk.locator.startOffset}–{chunk.locator.endOffset} · evidence{' '}
                    <code>{chunk.evidenceId}</code>
                  </p>
                </li>
              ))}
            </ol>
          )}
        </>
      ) : null}
    </section>
  );
}
