'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  DocumentListResponseSchema,
  type DocumentStatus,
  type DocumentVersion,
} from '@nexus/contracts';
import { Feedback, StatusBadge, type StatusTone } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { formatUtcTimestamp } from '../cases/format';
import { DocumentUpload } from './upload';

function documentTone(status: DocumentStatus): StatusTone {
  switch (status) {
    case 'ready':
      return 'success';
    case 'needs_review':
      return 'review';
    case 'rejected':
    case 'failed':
      return 'danger';
    default:
      return 'info';
  }
}

function duplicateLabel(
  document: DocumentVersion,
  documents: readonly DocumentVersion[],
): DocumentVersion | null {
  const earlier = documents
    .filter(
      (candidate) =>
        candidate.id !== document.id &&
        candidate.blobHash === document.blobHash &&
        candidate.createdAt <= document.createdAt,
    )
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  return earlier[0] ?? null;
}

export interface DocumentCenterProps {
  readonly canOperate: boolean;
}

export function DocumentCenter({ canOperate }: DocumentCenterProps) {
  const [documents, setDocuments] = useState<readonly DocumentVersion[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch('/api/v1/documents?limit=50', {
        cache: 'no-store',
        credentials: 'same-origin',
        signal,
      });
      if (!response.ok) {
        const problem = await readProblem(response);
        setError(problem.message ?? 'The document list could not be loaded.');
        return;
      }
      const parsed = DocumentListResponseSchema.safeParse(await response.json());
      if (!parsed.success) {
        setError('The document list response was not valid.');
        return;
      }
      setDocuments(parsed.data.items);
      setNextCursor(parsed.data.nextCursor);
    } catch (caught) {
      if (!(caught instanceof DOMException && caught.name === 'AbortError')) {
        setError('The document list could not reach the server.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, reloadToken]);

  return (
    <div className="nexus-stack" data-testid="document-center">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Document center</p>
          <h1>Source documents and extractions</h1>
          <p className="nexus-lede">
            Every upload is stored once, parsed in isolation and shown with its exact source spans.
            Structured fields are proposals from the extraction model until a human corrects them;
            the source text remains the authority.
          </p>
        </div>
      </div>

      <DocumentUpload
        canOperate={canOperate}
        onUploaded={() => setReloadToken((value) => value + 1)}
      />

      <section className="nexus-panel" aria-labelledby="documents-heading">
        <div className="nexus-panel__header">
          <h2 id="documents-heading">Current documents</h2>
          <StatusBadge tone="info">Newest first</StatusBadge>
        </div>
        {loading ? (
          <Feedback variant="loading" title="Loading documents" testId="document-loading" />
        ) : null}
        {error !== null ? (
          <Feedback variant="error" title="Documents unavailable" testId="document-error">
            {error}
          </Feedback>
        ) : null}
        {!loading && error === null && documents.length === 0 ? (
          <Feedback variant="empty" title="No documents yet" testId="document-empty">
            Upload a source document or launch a demo scenario to populate the center.
          </Feedback>
        ) : null}
        {documents.length > 0 ? (
          <div className="nexus-table-wrap">
            <table className="nexus-table" data-testid="document-table">
              <thead>
                <tr>
                  <th scope="col">Document</th>
                  <th scope="col">Type</th>
                  <th scope="col">Status</th>
                  <th scope="col">Pages</th>
                  <th scope="col">Received</th>
                  <th scope="col">Duplicate</th>
                </tr>
              </thead>
              <tbody>
                {documents.map((document) => {
                  const duplicate = duplicateLabel(document, documents);
                  return (
                    <tr key={document.id} data-testid={`document-row-${document.id}`}>
                      <td>
                        <Link href={`/documents/${document.documentId}`}>
                          {document.originalFilename}
                        </Link>
                        {document.caseId === null ? null : (
                          <>
                            {' '}
                            <Link href={`/cases/${document.caseId}`} className="nexus-hint">
                              open case
                            </Link>
                          </>
                        )}
                      </td>
                      <td>
                        <code>{document.mediaType}</code>
                      </td>
                      <td>
                        <StatusBadge tone={documentTone(document.status)}>
                          {document.status}
                        </StatusBadge>
                      </td>
                      <td>{document.pageCount ?? '—'}</td>
                      <td>{formatUtcTimestamp(document.createdAt)}</td>
                      <td>
                        {duplicate === null ? (
                          '—'
                        ) : (
                          <span data-testid={`document-duplicate-${document.id}`}>
                            <Link href={`/documents/${duplicate.documentId}`}>
                              Same bytes as {duplicate.originalFilename}
                            </Link>
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
        {nextCursor !== null ? (
          <p className="nexus-hint">
            More documents exist; this checkpoint view lists the newest 50.
          </p>
        ) : null}
      </section>
    </div>
  );
}
