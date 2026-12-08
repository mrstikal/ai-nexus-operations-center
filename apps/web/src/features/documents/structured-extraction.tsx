'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  StructuredExtractionLatestResponseSchema,
  StructuredExtractionResponseSchema,
  type DocumentStatus,
  type StructuredExtractionJob,
  type StructuredExtractionUsage,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { idempotencyKey, loadCsrfToken } from '../../lib/commands';
import {
  ExecutionAdmissionControls,
  type ExecutionLaunchInput,
} from '../execution/controls';

export interface StructuredExtractionPanelProps {
  readonly documentId: string;
  readonly blobHash: string;
  readonly parserStatus: DocumentStatus;
  readonly canOperate: boolean;
  readonly onCompleted: () => void;
}

const POLLABLE = new Set(['queued', 'running']);

export function StructuredExtractionPanel({
  documentId,
  blobHash,
  parserStatus,
  canOperate,
  onCompleted,
}: StructuredExtractionPanelProps) {
  const [job, setJob] = useState<StructuredExtractionJob | null>(null);
  const [usage, setUsage] = useState<StructuredExtractionUsage | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const completedRef = useRef<string | null>(null);
  const keyRef = useRef<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch(
        `/api/v1/documents/${documentId}/structured-extractions/latest`,
        {
          cache: 'no-store',
          credentials: 'same-origin',
          ...(signal === undefined ? {} : { signal }),
        },
      );
      if (!response.ok) {
        return;
      }
      const parsed = StructuredExtractionLatestResponseSchema.safeParse(
        await response.json(),
      );
      if (parsed.success) {
        setJob(parsed.data.job);
        setUsage(parsed.data.usage);
      }
    } catch {
      // The panel remains usable when the latest read is temporarily unavailable.
    }
  }, [documentId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  useEffect(() => {
    if (job === null || !POLLABLE.has(job.state)) {
      return;
    }
    const timer = setInterval(() => {
      void load();
    }, 1_500);
    return () => clearInterval(timer);
  }, [job, load]);

  useEffect(() => {
    if (
      job?.state === 'succeeded' &&
      job.revisionId !== null &&
      completedRef.current !== job.id
    ) {
      completedRef.current = job.id;
      onCompleted();
    }
  }, [job, onCompleted]);

  async function start(admissionId: string): Promise<void> {
    setError(null);
    setNotice(null);
    keyRef.current ??= idempotencyKey();
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setError(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const response = await fetch(
        `/api/v1/documents/${documentId}/structured-extractions`,
        {
          method: 'POST',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: {
            'content-type': 'application/json',
            'x-csrf-token': token.token,
            'idempotency-key': keyRef.current,
          },
          body: JSON.stringify({ admissionId }),
        },
      );
      if (!response.ok) {
        keyRef.current = null;
        const problem = await readProblem(response);
        setError(problem.message ?? 'The structured extraction was not queued.');
        return;
      }
      const parsed = StructuredExtractionResponseSchema.safeParse(
        await response.json(),
      );
      if (!parsed.success) {
        keyRef.current = null;
        setError('The structured extraction response was not valid.');
        return;
      }
      keyRef.current = null;
      setJob(parsed.data.job);
      setNotice(
        `Structured extraction ${parsed.data.job.id} is queued under the admitted ${parsed.data.job.mode} configuration.`,
      );
    } catch {
      setError('The structured extraction request could not reach the server.');
    }
  }

  const parserLabel =
    parserStatus === 'ready'
      ? 'Parsed and ready'
      : parserStatus === 'needs_review'
        ? 'Parser needs review; image-only vision may still help'
        : 'Not parsed yet';

  return (
    <section
      className="nexus-panel nexus-panel--nested"
      aria-labelledby="structured-extraction-heading"
      data-testid="structured-extraction-panel"
    >
      <div className="nexus-panel__header">
        <h3 id="structured-extraction-heading">Standalone document AI</h3>
        <StatusBadge tone={job?.state === 'succeeded' ? 'success' : 'info'}>
          {job?.state ?? 'Not requested'}
        </StatusBadge>
      </div>
      <p className="nexus-hint">
        Upload and deterministic parsing never spend inference money. Classification, extraction
        and any bounded vision fallback run only from an explicit Replay/Live admission; a live
        maximum covers all three against the document budget account.
      </p>
      {!canOperate ? (
        <StatusBadge tone="neutral">Standalone document AI requires the operator role</StatusBadge>
      ) : null}
      <dl className="nexus-detail-list">
        <div>
          <dt>Parser</dt>
          <dd data-testid="structured-parser-status">{parserLabel}</dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd data-testid="structured-model-status">
            {job === null
              ? 'No model extraction has run.'
              : `${job.state}${job.errorClass === null ? '' : ` · ${job.errorClass}`}`}
          </dd>
        </div>
        <div>
          <dt>Human review</dt>
          <dd data-testid="structured-review-status">
            {job?.reviewRequired === true
              ? `Required${job.reviewReason === null ? '' : ` · ${job.reviewReason}`}`
              : job?.state === 'succeeded'
                ? 'Not required by the recorded revision'
                : 'No revision yet'}
          </dd>
        </div>
        <div>
          <dt>Vision fallback</dt>
          <dd data-testid="structured-vision-status">
            {job?.visionStatus === null || job?.visionStatus === undefined
              ? 'Not evaluated'
              : `${job.visionStatus}${job.visionReason === null ? '' : ` · ${job.visionReason}`}`}
          </dd>
        </div>
        {job?.revisionId ? (
          <div>
            <dt>Revision</dt>
            <dd>
              <code data-testid="structured-revision-id">{job.revisionId}</code>
            </dd>
          </div>
        ) : null}
        <div>
          <dt>Executed model</dt>
          <dd data-testid="structured-execution-model">
            {usage?.configRevision === null || usage?.configRevision === undefined
              ? 'No recorded configuration'
              : `${usage.configRevision}${usage.model === null ? '' : ` · ${usage.model}`}`}
          </dd>
        </div>
        <div>
          <dt>Document account spend</dt>
          <dd data-testid="structured-usage">
            {usage === null
              ? 'No recorded calls'
              : `${usage.calls} call(s) · settled ${usage.settledMicrousd} µUSD · reserved ${usage.reservedMicrousd} µUSD · uncertain ${usage.uncertainMicrousd} µUSD`}
          </dd>
        </div>
      </dl>
      <ExecutionAdmissionControls
        defaultMaxMicrousd="50000"
        disabled={!canOperate}
        inputParts={['structured-extraction', documentId, blobHash]}
        launchTestId="structured-extraction-start"
        onLaunch={(input: ExecutionLaunchInput) => start(input.admissionId)}
        operationKind="document"
        pending={job !== null && POLLABLE.has(job.state)}
        requiredCapabilities={[
          'Parser page text and source spans',
          'Document classification and structured extraction',
          'Source/evidence validation with human review',
          'Optional bounded vision only for unreadable required fields',
        ]}
      />
      {notice !== null ? (
        <Feedback variant="notice" title="Structured extraction" testId="structured-extraction-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Structured extraction was not queued" testId="structured-extraction-error">
          {error}
        </Feedback>
      ) : null}
    </section>
  );
}
