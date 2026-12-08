'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { KnowledgeIndexBatch } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import {
  KnowledgeRequestError,
  createKnowledgeIndexBatch,
  fetchKnowledgeIndexBatchLatest,
} from './api';
import {
  ExecutionAdmissionControls,
  type ExecutionLaunchInput,
} from '../execution/controls';
import { formatMicrousd } from '../execution/input-hash';

export interface KnowledgeIndexBatchPanelProps {
  readonly canAdmin: boolean;
  readonly onFinished?: () => void;
}

const POLLABLE = new Set(['queued', 'running']);

/**
 * Explicit admitted indexing/rebuild control. Publication, activation and
 * feature-flag changes never start embeddings; only the server-validated
 * indexing admission and this durable batch (or an equivalent worker job) can.
 */
export function KnowledgeIndexBatchPanel({
  canAdmin,
  onFinished,
}: KnowledgeIndexBatchPanelProps) {
  const [batch, setBatch] = useState<KnowledgeIndexBatch | null>(null);
  const [rebuild, setRebuild] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const completedRef = useRef<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const latest = await fetchKnowledgeIndexBatchLatest();
      setBatch(latest);
    } catch (caught) {
      if (signal?.aborted !== true) {
        setError(
          caught instanceof KnowledgeRequestError
            ? caught.message
            : 'The indexing batch status could not be loaded.',
        );
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (batch === null || !POLLABLE.has(batch.state)) {
      return;
    }
    const timer = setInterval(() => {
      void load();
    }, 1_500);
    return () => clearInterval(timer);
  }, [batch, load]);

  useEffect(() => {
    if (
      batch !== null &&
      !POLLABLE.has(batch.state) &&
      completedRef.current !== batch.id
    ) {
      completedRef.current = batch.id;
      onFinished?.();
    }
  }, [batch, onFinished]);

  async function start(input: ExecutionLaunchInput): Promise<void> {
    setError(null);
    setNotice(null);
    try {
      const created = await createKnowledgeIndexBatch({
        admissionId: input.admissionId,
        rebuild,
      });
      setBatch(created);
      setNotice(
        `Indexing batch ${created.id} is queued in ${created.mode} mode. Publication and activation alone never spend inference money.`,
      );
    } catch (caught) {
      setError(
        caught instanceof KnowledgeRequestError
          ? caught.message
          : 'The indexing batch was not queued.',
      );
    }
  }

  return (
    <section
      className="nexus-panel"
      aria-labelledby="knowledge-index-batch-heading"
      data-testid="knowledge-index-batch-panel"
    >
      <div className="nexus-panel__header">
        <h2 id="knowledge-index-batch-heading">Admitted indexing and rebuild</h2>
        <StatusBadge
          tone={
            batch?.state === 'succeeded'
              ? 'success'
              : batch?.state === 'failed'
                ? 'review'
                : 'info'
          }
        >
          <span data-testid="knowledge-index-batch-state">
            {batch?.state ?? 'No batch'}
          </span>
        </StatusBadge>
      </div>
      <p className="nexus-hint">
        Embedding the published chunks is an explicit, bounded operation. The worker resolves the
        embedding model, space and price from the admitted configuration pin; replay uses its own
        deterministic space with zero inference spend.
      </p>
      <dl className="nexus-detail-list">
        <div>
          <dt>Mode</dt>
          <dd data-testid="knowledge-index-batch-mode">{batch?.mode ?? '—'}</dd>
        </div>
        <div>
          <dt>Embedding identity</dt>
          <dd data-testid="knowledge-index-batch-identity">
            {batch === null
              ? 'No batch has been requested.'
              : `${batch.identity.space} · ${batch.identity.model} (${batch.identity.dimensions})`}
          </dd>
        </div>
        <div>
          <dt>Selected sources</dt>
          <dd data-testid="knowledge-index-batch-sources">
            {batch === null
              ? '—'
              : batch.documentIds.length === 0
                ? 'All published sources (top-up of newly published chunks)'
                : `${batch.documentIds.length} pinned published source(s)`}
          </dd>
        </div>
        <div>
          <dt>Admitted maximum</dt>
          <dd>{batch === null ? '—' : formatMicrousd(batch.maxMicrousd)}</dd>
        </div>
        <div>
          <dt>Progress</dt>
          <dd data-testid="knowledge-index-batch-progress">
            {batch === null
              ? '—'
              : `${batch.embeddedChunks} chunk(s) embedded · ${batch.activated ? 'generation activated' : 'not activated'}`}
          </dd>
        </div>
        <div>
          <dt>Failure</dt>
          <dd data-testid="knowledge-index-batch-error">
            {batch?.errorClass ?? 'None reported'}
          </dd>
        </div>
      </dl>
      {canAdmin ? (
        <>
          <label className="nexus-field" htmlFor="knowledge-index-rebuild">
            <span>
              <input
                checked={rebuild}
                data-testid="knowledge-index-rebuild"
                id="knowledge-index-rebuild"
                onChange={(event) => setRebuild(event.target.checked)}
                type="checkbox"
              />{' '}
              Full rebuild into a new generation (keeps the previous generation queryable)
            </span>
          </label>
          <ExecutionAdmissionControls
            defaultMaxMicrousd="500000"
            disabled={!canAdmin}
            inputParts={[
              'knowledge-index-batch',
              rebuild ? 'rebuild' : 'top-up',
            ]}
            launchTestId="knowledge-index-batch-start"
            onLaunch={(input: ExecutionLaunchInput) => start(input)}
            operationKind="indexing"
            pending={batch !== null && POLLABLE.has(batch.state)}
            requiredCapabilities={[
              'A published knowledge source in this sandbox',
              'A pinned embedding route and price in the admitted configuration',
              'A bounded indexing budget account owned by this batch',
              'Replay uses deterministic vectors and bounded zero spend',
            ]}
          />
        </>
      ) : (
        <StatusBadge tone="neutral">
          Starting an indexing batch requires the admin role
        </StatusBadge>
      )}
      {notice !== null ? (
        <Feedback variant="notice" title="Indexing batch" testId="knowledge-index-batch-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Indexing was not queued" testId="knowledge-index-batch-error-notice">
          {error}
        </Feedback>
      ) : null}
    </section>
  );
}
