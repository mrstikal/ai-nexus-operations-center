'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import type { KnowledgeDocumentDetail } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import {
  KnowledgeRequestError,
  fetchKnowledgeDocumentDetail,
} from './api';
import { KnowledgePublish } from './publish';
import { KnowledgeSearch } from './search';
import { KnowledgeSource } from './source';
import { KnowledgeVersions } from './versions';

export interface KnowledgeDocumentDetailProps {
  readonly documentId: string;
  readonly canAdmin: boolean;
  readonly canSearch: boolean;
}

export function KnowledgeDocumentDetail({
  documentId,
  canAdmin,
  canSearch,
}: KnowledgeDocumentDetailProps) {
  const [detail, setDetail] = useState<KnowledgeDocumentDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [generation, setGeneration] = useState<number | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const loadedIdRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    // A publication/revocation refresh must not unmount the state-bearing
    // publish panel (its success notice). Show the loading view only for the
    // first load of this document id.
    if (loadedIdRef.current !== documentId) {
      setLoading(true);
    }
    setError(null);
    try {
      const found = await fetchKnowledgeDocumentDetail(documentId);
      loadedIdRef.current = documentId;
      setDetail(found);
    } catch (caught) {
      setError(
        caught instanceof KnowledgeRequestError
          ? caught.message
          : 'The knowledge document could not be loaded.',
      );
    } finally {
      setLoading(false);
    }
  }, [documentId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return <Feedback variant="loading" title="Loading knowledge document" testId="knowledge-document-loading" />;
  }
  if (error !== null || detail === null) {
    return (
      <div className="nexus-stack">
        <Feedback variant="error" title="Knowledge document unavailable" testId="knowledge-document-error">
          {error ?? 'The knowledge document was not found.'}
        </Feedback>
        <Link href="/knowledge">Back to knowledge</Link>
      </div>
    );
  }

  const { document, versions } = detail;
  return (
    <div className="nexus-stack" data-testid="knowledge-document">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">
            <Link href="/knowledge">Knowledge</Link> / {document.id.slice(0, 8)}…
          </p>
          <h1>{document.sourcePath}</h1>
          <p className="nexus-lede">
            Immutable parsed versions, publication state and scoped retrieval evidence. The compiled
            policy bundle remains the only executable authority.
          </p>
        </div>
        <StatusBadge tone={document.kind === 'policy' ? 'review' : document.kind === 'memory' ? 'neutral' : 'info'}>
          {document.kind}
        </StatusBadge>
      </div>
      {generation !== null ? (
        <Feedback variant="notice" title="Committed retrieval generation" testId="knowledge-generation">
          Generation {generation} is committed. Caches must recheck it before serving a hit; no
          generation is moved by the browser.
        </Feedback>
      ) : null}
      {actionNotice !== null ? (
        <Feedback variant="notice" title="Knowledge state changed" testId="knowledge-action-notice">
          {actionNotice}
        </Feedback>
      ) : null}
      <KnowledgeVersions document={document} versions={versions} />
      <div className="nexus-knowledge-layout">
        <KnowledgeSource document={document} />
        <KnowledgePublish
          canAdmin={canAdmin}
          document={document}
          draftVersion={detail.currentDraftVersion}
          onPublished={(result) => {
            setGeneration(result.retrievalGeneration);
            setActionNotice(
              result.changed
                ? `Published version ${result.version.versionNo}. Committed retrieval generation ${result.retrievalGeneration}; ${result.expiredProposalIds.length} open proposal(s) expired because executable policy changed.`
                : `Version ${result.version.versionNo} was already current; no generation change.`,
            );
            void load();
          }}
          onRevoked={(result) => {
            setGeneration(result.retrievalGeneration);
            setActionNotice(
              `Revoked version ${result.version.versionNo}. Committed retrieval generation ${result.retrievalGeneration}; the source is excluded from new results.`,
            );
            void load();
          }}
          publishedVersion={detail.currentPublishedVersion}
        />
      </div>
      <KnowledgeSearch
        canSearch={canSearch}
        focusVersionId={document.latestVersion?.state === 'published' ? document.latestVersion.id : null}
      />
    </div>
  );
}
