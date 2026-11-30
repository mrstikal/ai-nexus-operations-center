import type {
  KnowledgeDocument,
  KnowledgeVersion,
} from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';
import {
  KNOWLEDGE_KIND_LABELS,
  KNOWLEDGE_STATE_LABELS,
  effectiveLabel,
  knowledgeStateTone,
  policyAuthorityLabel,
} from './model';

export interface KnowledgeVersionsProps {
  readonly document: KnowledgeDocument;
  readonly versions: readonly KnowledgeVersion[];
}

export function KnowledgeVersions({ document, versions }: KnowledgeVersionsProps) {
  const version = versions[0] ?? document.latestVersion;
  if (version === null) {
    return (
      <Feedback variant="empty" title="No version" testId="knowledge-version-empty">
        This document has no parsed version yet. Register a reviewed source to create a draft.
      </Feedback>
    );
  }
  const historical =
    version.state === 'superseded' || version.state === 'withdrawn';
  return (
    <section className="nexus-panel" aria-labelledby="knowledge-version-heading" data-testid="knowledge-version">
      <div className="nexus-panel__header">
        <h2 id="knowledge-version-heading">Latest version</h2>
        <div className="nexus-inline-status">
          <StatusBadge tone="info">{KNOWLEDGE_KIND_LABELS[document.kind]}</StatusBadge>
          <StatusBadge tone={knowledgeStateTone(version.state)}>
            <span data-testid="knowledge-version-state">
              {KNOWLEDGE_STATE_LABELS[version.state]}
            </span>
          </StatusBadge>
        </div>
      </div>
      <dl className="nexus-detail-list">
        <div>
          <dt>Version</dt>
          <dd data-testid="knowledge-version-number">v{version.versionNo}</dd>
        </div>
        <div>
          <dt>Effective window</dt>
          <dd data-testid="knowledge-effective">{effectiveLabel(version)}</dd>
        </div>
        <div>
          <dt>Published</dt>
          <dd>{version.publishedAt ?? '—'}</dd>
        </div>
        <div>
          <dt>Withdrawn</dt>
          <dd>{version.withdrawnAt ?? '—'}</dd>
        </div>
        <div>
          <dt>Source path</dt>
          <dd>
            <code data-testid="knowledge-source-path">{version.sourcePath}</code>
          </dd>
        </div>
        <div>
          <dt>Content SHA-256</dt>
          <dd>
            <code>{version.contentSha256}</code>
          </dd>
        </div>
        <div>
          <dt>Parsed size</dt>
          <dd data-testid="knowledge-parsed-size">
            {version.charCount} code points · {version.chunkCount} chunk(s)
          </dd>
        </div>
        <div>
          <dt>Authority binding</dt>
          <dd data-testid="knowledge-policy-authority">{policyAuthorityLabel(version)}</dd>
        </div>
      </dl>
      {historical ? (
        <Feedback variant="notice" title="Historical version" testId="knowledge-historical">
          This version is no longer current and is excluded from new retrieval results. Its text and
          citations remain auditable through evidence history.
        </Feedback>
      ) : null}
      {document.kind === 'memory' ? (
        <Feedback variant="read-only" title="Operational memory projection" testId="knowledge-memory-readonly">
          This is a read-only projection of an approved operational memory revision. It is managed by
          the memory review lifecycle, never published or edited here.
        </Feedback>
      ) : null}
      <details open={versions.length > 1} data-testid="knowledge-version-history">
        <summary>Version history ({versions.length})</summary>
        <ol className="nexus-list">
          {versions.map((entry) => (
            <li key={entry.id} data-testid="knowledge-history-version">
              <strong>v{entry.versionNo}</strong> · {KNOWLEDGE_STATE_LABELS[entry.state]} ·{' '}
              {effectiveLabel(entry)}
            </li>
          ))}
        </ol>
      </details>
      <p className="nexus-hint">
        Versions are immutable. Older superseded/withdrawn versions remain in evidence history; this
        screen does not rewrite or delete them.
      </p>
    </section>
  );
}
