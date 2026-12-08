'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  DocumentExtractionViewSchema,
  DocumentListResponseSchema,
  DocumentPagesResponseSchema,
  DocumentVersionSchema,
  RunDetailSchema,
  StructuredExtractionLatestResponseSchema,
  type DocumentExtractionRevision,
  type DocumentExtractionView,
  type DocumentVersion,
  type FieldSource,
  type RunDetail,
  type StructuredExtractionUsage,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { loadCsrfToken } from '../../lib/commands';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { formatUtcTimestamp } from '../cases/format';
import { CorrectionForm } from './correction';
import { ExtractedFields } from './extracted-fields';
import { SourceViewer } from './viewer';
import { DocumentCaseLauncher } from './case-launch';
import { StructuredExtractionPanel } from './structured-extraction';

export interface DocumentDetailProps {
  readonly documentId: string;
  readonly canOperate: boolean;
}

interface LoadedDocument {
  readonly document: DocumentVersion;
  readonly extraction: DocumentExtractionView | null;
  readonly pages: ReadonlyArray<{ readonly page: number; readonly text: string }>;
  readonly duplicates: readonly DocumentVersion[];
  readonly run: RunDetail | null;
  readonly structuredUsage: StructuredExtractionUsage | null;
}

export function DocumentDetail({ documentId, canOperate }: DocumentDetailProps) {
  const [data, setData] = useState<LoadedDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<FieldSource | null>(null);
  const [correctionNotice, setCorrectionNotice] = useState<string | null>(null);
  const [resumeNotice, setResumeNotice] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);

  const load = useCallback(
    async (signal: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const [
          documentResponse,
          extractionResponse,
          pagesResponse,
          listResponse,
          structuredResponse,
        ] = await Promise.all([
          fetch(`/api/v1/documents/${documentId}`, {
            cache: 'no-store',
            credentials: 'same-origin',
            signal,
          }),
          fetch(`/api/v1/documents/${documentId}/extraction`, {
            cache: 'no-store',
            credentials: 'same-origin',
            signal,
          }),
          fetch(`/api/v1/documents/${documentId}/pages`, {
            cache: 'no-store',
            credentials: 'same-origin',
            signal,
          }),
          fetch('/api/v1/documents?limit=100', {
            cache: 'no-store',
            credentials: 'same-origin',
            signal,
          }),
          fetch(`/api/v1/documents/${documentId}/structured-extractions/latest`, {
            cache: 'no-store',
            credentials: 'same-origin',
            signal,
          }),
        ]);
        if (!documentResponse.ok) {
          const problem = await readProblem(documentResponse);
          setError(problem.message ?? 'The document could not be loaded.');
          return;
        }
        const documentParsed = DocumentVersionSchema.safeParse(await documentResponse.json());
        if (!documentParsed.success) {
          setError('The document response was not valid.');
          return;
        }
        const extractionParsed = extractionResponse.ok
          ? DocumentExtractionViewSchema.safeParse(await extractionResponse.json())
          : null;
        const pagesParsed = pagesResponse.ok
          ? DocumentPagesResponseSchema.safeParse(await pagesResponse.json())
          : null;
        const listParsed = listResponse.ok
          ? DocumentListResponseSchema.safeParse(await listResponse.json())
          : null;
        const structuredParsed = structuredResponse.ok
          ? StructuredExtractionLatestResponseSchema.safeParse(
              await structuredResponse.json(),
            )
          : null;
        const document = documentParsed.data;
        const documents = listParsed?.success ? listParsed.data.items : [];
        let run: RunDetail | null = null;
        if (document.caseId !== null) {
          const runResponse = await fetch(`/api/v1/cases/${document.caseId}/run`, {
            cache: 'no-store',
            credentials: 'same-origin',
            signal,
          });
          if (runResponse.ok) {
            const parsed = RunDetailSchema.safeParse(await runResponse.json());
            run = parsed.success ? parsed.data : null;
          }
        }
        setData({
          document,
          extraction: extractionParsed?.success ? extractionParsed.data : null,
          pages: pagesParsed?.success ? pagesParsed.data.pages : [],
          duplicates: documents.filter(
            (candidate) => candidate.id !== document.id && candidate.blobHash === document.blobHash,
          ),
          run,
          structuredUsage: structuredParsed?.success
            ? structuredParsed.data.usage
            : null,
        });
      } catch (caught) {
        if (!(caught instanceof DOMException && caught.name === 'AbortError')) {
          setError('The document could not reach the server.');
        }
      } finally {
        setLoading(false);
      }
    },
    [documentId],
  );

  useEffect(() => {
    // The component instance survives a client-side navigation between
    // document detail routes, so source offsets and notices from the previous
    // document must not highlight or label the newly loaded document.
    setSelected(null);
    setCorrectionNotice(null);
    setResumeNotice(null);
  }, [documentId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reloadToken]);

  const refresh = useCallback((message: string) => {
    setCorrectionNotice(message);
    setReloadToken((value) => value + 1);
  }, []);

  async function resumeRun(): Promise<void> {
    const run = data?.run;
    if (!run || resuming) {
      return;
    }
    setResuming(true);
    setResumeNotice(null);
    try {
      const token = await loadCsrfToken();
      if (token.token === null) {
        setResumeNotice(token.message ?? 'The security token could not be loaded.');
        return;
      }
      const response = await fetch(`/api/v1/runs/${run.id}/resume`, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/json',
          'x-csrf-token': token.token,
        },
        body: JSON.stringify({ cause: 'human_input' }),
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setResumeNotice(problem.message ?? 'The run resume was rejected.');
        return;
      }
      setResumeNotice(
        'Resume recorded. The workflow re-reads the corrected extraction and reruns the deterministic reconciliation.',
      );
      setReloadToken((value) => value + 1);
    } catch {
      setResumeNotice('The resume request could not reach the server.');
    } finally {
      setResuming(false);
    }
  }

  if (loading) {
    return <Feedback variant="loading" title="Loading document" testId="document-detail-loading" />;
  }
  if (error !== null || data === null) {
    return (
      <Feedback variant="error" title="Document unavailable" testId="document-detail-error">
        {error ?? 'The document could not be loaded.'}
      </Feedback>
    );
  }

  const { document, extraction, pages, duplicates, run, structuredUsage } = data;
  const latest: DocumentExtractionRevision | null = extraction?.latest ?? null;
  const canResume = canOperate && run !== null && run.status === 'waiting_input';

  return (
    <div className="nexus-stack" data-testid="document-detail">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">
            <Link href="/documents">Documents</Link> / {document.documentId.slice(0, 8)}…
          </p>
          <h1>{document.originalFilename}</h1>
          <p className="nexus-lede">
            Original filename is display metadata only; stored bytes have a random internal name and
            are rendered inert in this viewer.
          </p>
        </div>
        <div className="nexus-inline-status">
          <StatusBadge tone={document.status === 'ready' ? 'success' : 'review'}>
            {document.status}
          </StatusBadge>
          {document.caseId === null ? null : (
            <Link className="nexus-button nexus-button--secondary" href={`/cases/${document.caseId}`}>
              Open case
            </Link>
          )}
        </div>
      </div>

      <section className="nexus-panel" aria-labelledby="document-meta-heading" data-testid="document-meta">
        <div className="nexus-panel__header">
          <h2 id="document-meta-heading">Source metadata</h2>
          <span className="nexus-hint">Revision and parser are explicit</span>
        </div>
        <dl className="nexus-detail-list">
          <div>
            <dt>Media type</dt>
            <dd>
              <code>{document.mediaType}</code>
            </dd>
          </div>
          <div>
            <dt>Size</dt>
            <dd>{document.sizeBytes.toLocaleString('en-GB')} bytes</dd>
          </div>
          <div>
            <dt>Pages</dt>
            <dd>{document.pageCount ?? 'not extracted'}</dd>
          </div>
          <div>
            <dt>Parser</dt>
            <dd>{document.parserVersion ?? 'not started'}</dd>
          </div>
          <div>
            <dt>Received</dt>
            <dd>{formatUtcTimestamp(document.createdAt)}</dd>
          </div>
          <div>
            <dt>Content hash</dt>
            <dd>
              <code data-testid="document-hash">{document.blobHash.slice(0, 16)}…</code>
            </dd>
          </div>
          <div>
            <dt>Source file</dt>
            <dd>
              <a
                data-testid="document-download"
                href={`/api/v1/documents/${document.documentId}/content`}
                rel="noreferrer"
              >
                Download attachment
              </a>{' '}
              <span className="nexus-hint">
                Download-only: inline PDF rendering is intentionally not enabled.
              </span>
            </dd>
          </div>
        </dl>
        {duplicates.length > 0 ? (
          <Feedback variant="notice" title="Duplicate bytes" testId="document-duplicate">
            These documents hold the same bytes:{' '}
            {duplicates.map((duplicate, index) => (
              <span key={duplicate.id}>
                {index > 0 ? ', ' : ''}
                <Link href={`/documents/${duplicate.documentId}`}>{duplicate.originalFilename}</Link>
              </span>
            ))}
            . Reconciliation still uses the normalized invoice identity, not just the bytes.
          </Feedback>
        ) : null}
      </section>

      {document.caseId === null && canOperate ? (
        <DocumentCaseLauncher
          documentId={document.documentId}
          filename={document.originalFilename}
          canOperate={canOperate}
          reusedRevisionNumber={latest?.revisionNumber ?? null}
          priorSpendMicrousd={structuredUsage?.settledMicrousd ?? null}
        />
      ) : null}

      {document.caseId === null &&
      (document.status === 'ready' || document.status === 'needs_review') ? (
        <StructuredExtractionPanel
          documentId={document.documentId}
          blobHash={document.blobHash}
          parserStatus={document.status}
          canOperate={canOperate}
          onCompleted={() =>
            refresh('Structured extraction revision saved. Review fields and sources below.')
          }
        />
      ) : null}

      {extraction === null || latest === null ? (
        <>
          <div {...tourAnchorProps('document.correction')}>
            <Feedback variant="empty" title="No structured extraction" testId="extraction-empty">
              The document has no structured extraction yet. Wait for processing, or review a scan
              whose OCR produced no usable text. The stored page text remains inspectable below.
            </Feedback>
          </div>
          <SourceViewer pages={pages} selected={selected} />
        </>
      ) : (
        <>
          <ExtractedFields
            revision={latest}
            previous={extraction.previous}
            selected={selected}
            onSelect={setSelected}
          />
          <SourceViewer pages={pages.length > 0 ? pages : extraction.pages} selected={selected} />
          {correctionNotice !== null ? (
            <Feedback variant="notice" title="Correction saved" testId="correction-notice">
              {correctionNotice}
            </Feedback>
          ) : null}
          <CorrectionForm
            canOperate={canOperate}
            documentId={document.documentId}
            revision={latest}
            onCorrected={(revision, message) => {
              setSelected(null);
              refresh(message || `Revision ${revision.revisionNumber} saved.`);
            }}
          />
        </>
      )}

      {run !== null && run.status === 'waiting_input' ? (
        <section className="nexus-panel" aria-labelledby="resume-heading" data-testid="resume-panel" {...tourAnchorProps('document.resume')}>
          <div className="nexus-panel__header">
            <h3 id="resume-heading">Resume the waiting reconciliation</h3>
            <StatusBadge tone="review">{run.waitReason?.kind ?? 'waiting'}</StatusBadge>
          </div>
          <p className="nexus-hint">
            The run is waiting for human review. After saving a correction, resume it so the
            deterministic workflow re-reads the latest revision and rebuilds the report.
          </p>
          <div className="nexus-form-actions">
            <button
              className="nexus-button nexus-button--primary"
              data-testid="resume-submit"
              disabled={!canResume || resuming}
              onClick={() => {
                void resumeRun();
              }}
              type="button"
            >
              {resuming ? 'Resuming…' : 'Resume waiting run'}
            </button>
            <span className="nexus-hint">
              The resume uses the ordinary workflow control path; it cannot approve or execute an
              action.
            </span>
          </div>
          {resumeNotice !== null ? (
            <Feedback variant="notice" title="Workflow control" testId="resume-notice">
              {resumeNotice}
            </Feedback>
          ) : null}
          {!canOperate ? (
            <p className="nexus-hint">Resuming requires the operator role.</p>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
