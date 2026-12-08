'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { KnowledgeDocument } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import { KnowledgeRequestError, fetchKnowledgePage } from './api';
import {
  KNOWLEDGE_KIND_LABELS,
  KNOWLEDGE_STATE_LABELS,
  knowledgeStateTone,
} from './model';
import { KnowledgeIndexPanel } from './index-status';
import { KnowledgeIndexBatchPanel } from './index-batch';
import { KnowledgeHybridQuery } from './hybrid-query';
import { KnowledgeSearch } from './search';
import { KnowledgeUpload } from './upload';

export interface KnowledgeCenterProps {
  readonly canAdmin: boolean;
  readonly canSearch: boolean;
}

export function KnowledgeCenter({ canAdmin, canSearch }: KnowledgeCenterProps) {
  const router = useRouter();
  const [items, setItems] = useState<KnowledgeDocument[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [indexRefresh, setIndexRefresh] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const page = await fetchKnowledgePage(null);
      setItems([...page.items]);
      setNextCursor(page.nextCursor);
    } catch (caught) {
      setError(
        caught instanceof KnowledgeRequestError
          ? caught.message
          : 'The knowledge catalog could not be loaded.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function loadMore(): Promise<void> {
    if (nextCursor === null || loadingMore) {
      return;
    }
    setLoadingMore(true);
    try {
      const page = await fetchKnowledgePage(nextCursor);
      setItems((current) => [...current, ...page.items]);
      setNextCursor(page.nextCursor);
    } catch (caught) {
      setError(
        caught instanceof KnowledgeRequestError
          ? caught.message
          : 'The next knowledge page could not be loaded.',
      );
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="nexus-stack" data-testid="knowledge-center">
      <div className="nexus-page-heading">
        <div>
          <p className="nexus-eyebrow">Knowledge lifecycle</p>
          <h1>Knowledge</h1>
          <p className="nexus-lede">
            Register reviewed sources, publish or revoke immutable versions and search the published
            sandbox. Executable authority stays in the compiled policy bundle; AI-written or
            retrieved text never becomes a rule here.
          </p>
        </div>
        <StatusBadge tone="info">Read-only projections labelled</StatusBadge>
      </div>

      {notice !== null ? (
        <Feedback variant="notice" title="Knowledge updated" testId="knowledge-notice">
          {notice}
        </Feedback>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Knowledge unavailable" testId="knowledge-error">
          {error}
        </Feedback>
      ) : null}
      {canAdmin ? (
        <KnowledgeUpload
          onIngested={(documentId) => {
            setNotice('Draft registered. Review the parsed version metadata before publishing.');
            router.push(`/knowledge/${documentId}`);
          }}
        />
      ) : null}

      <section className="nexus-panel" aria-labelledby="knowledge-catalog-heading" data-testid="knowledge-catalog">
        <div className="nexus-panel__header">
          <h2 id="knowledge-catalog-heading">Catalog</h2>
          <span className="nexus-hint">{items.length} loaded · cursor-paginated</span>
        </div>
        {loading ? (
          <Feedback variant="loading" title="Loading knowledge" testId="knowledge-loading">
            Reading the bounded catalog page.
          </Feedback>
        ) : items.length === 0 ? (
          <Feedback variant="empty" title="No knowledge source" testId="knowledge-empty">
            {canAdmin
              ? 'No source has been registered in this sandbox. Register a reviewed fixture path to create a draft.'
              : 'No knowledge source has been registered in this sandbox.'}
          </Feedback>
        ) : (
          <div className="nexus-table-wrap">
            <table className="nexus-table">
              <caption className="nexus-hint">
                Knowledge documents and their latest immutable version
              </caption>
              <thead>
                <tr>
                  <th scope="col">Source</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Latest version</th>
                  <th scope="col">Effective</th>
                  <th scope="col">Parsed</th>
                </tr>
              </thead>
              <tbody>
                {items.map((document) => (
                  <tr key={document.id} data-testid="knowledge-row">
                    <td>
                      <Link href={`/knowledge/${document.id}`}>
                        <code>{document.sourcePath}</code>
                      </Link>
                      {document.policyId === null ? null : (
                        <p className="nexus-hint">policy: {document.policyId}</p>
                      )}
                    </td>
                    <td>
                      <StatusBadge tone={document.kind === 'policy' ? 'review' : document.kind === 'memory' ? 'neutral' : 'info'}>
                        {KNOWLEDGE_KIND_LABELS[document.kind]}
                      </StatusBadge>
                    </td>
                    <td>
                      {document.latestVersion === null ? (
                        <span className="nexus-hint">No version</span>
                      ) : (
                        <>
                          <StatusBadge tone={knowledgeStateTone(document.latestVersion.state)}>
                            {KNOWLEDGE_STATE_LABELS[document.latestVersion.state]}
                          </StatusBadge>
                          <p className="nexus-hint">v{document.latestVersion.versionNo}</p>
                        </>
                      )}
                    </td>
                    <td>
                      {document.latestVersion === null
                        ? '—'
                        : document.latestVersion.effectiveFrom}
                    </td>
                    <td>
                      {document.latestVersion === null
                        ? '—'
                        : `${document.latestVersion.charCount} chars · ${document.latestVersion.chunkCount} chunks`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {nextCursor !== null ? (
          <div className="nexus-form-actions">
            <button
              className="nexus-button nexus-button--quiet"
              data-testid="knowledge-load-more"
              disabled={loadingMore}
              onClick={() => {
                void loadMore();
              }}
              type="button"
            >
              {loadingMore ? 'Loading…' : 'Load more'}
            </button>
          </div>
        ) : null}
      </section>

      <KnowledgeIndexPanel key={indexRefresh} />
      <KnowledgeIndexBatchPanel
        canAdmin={canAdmin}
        onFinished={() => setIndexRefresh((current) => current + 1)}
      />
      <KnowledgeSearch canSearch={canSearch} />
      <KnowledgeHybridQuery canSearch={canSearch} />
    </div>
  );
}
