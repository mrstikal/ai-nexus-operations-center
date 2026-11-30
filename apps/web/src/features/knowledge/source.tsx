import Link from 'next/link';
import type { KnowledgeDocument } from '@nexus/contracts';
import { Feedback, StatusBadge } from '@nexus/ui';

export interface KnowledgeSourceProps {
  readonly document: KnowledgeDocument;
}

/**
 * Authority summary for one source. The browser never edits the canonical
 * policy text and cannot turn a retrieved or AI-written document into an
 * executable rule; the compiled policy bundle remains the only authority.
 */
export function KnowledgeSource({ document }: KnowledgeSourceProps) {
  const version = document.latestVersion;
  return (
    <section className="nexus-panel" aria-labelledby="knowledge-source-heading" data-testid="knowledge-source">
      <div className="nexus-panel__header">
        <h2 id="knowledge-source-heading">Source and authority</h2>
        <StatusBadge tone={document.kind === 'policy' ? 'review' : document.kind === 'memory' ? 'neutral' : 'info'}>
          {document.kind}
        </StatusBadge>
      </div>
      <dl className="nexus-detail-list">
        <div>
          <dt>Reviewed source path</dt>
          <dd>
            <code>{document.sourcePath}</code>
          </dd>
        </div>
        <div>
          <dt>Policy identifier</dt>
          <dd>{document.policyId ?? 'None · not executable'}</dd>
        </div>
        <div>
          <dt>Latest content hash</dt>
          <dd>
            <code>{version?.contentSha256 ?? 'No version'}</code>
          </dd>
        </div>
      </dl>
      {document.kind === 'policy' ? (
        <Feedback variant="notice" title="Canonical policy binding" testId="knowledge-policy-authority">
          This is a reviewed source for the compiled <code>northstar-v1</code> policy. Publication is
          accepted only when the exact source path and SHA-256 match the loaded bundle; the browser
          cannot edit thresholds, roles, approvals or policy code.
        </Feedback>
      ) : null}
      {document.kind === 'informational' ? (
        <Feedback variant="notice" title="Informational only" testId="knowledge-informational-authority">
          Informational text can explain behavior but can never supply executable rules, thresholds,
          roles or approvals. Only the compiled policy bundle does that.
        </Feedback>
      ) : null}
      {document.kind === 'memory' ? (
        <Feedback variant="read-only" title="Derived from reviewed operational memory" testId="knowledge-source-memory">
          This projection is read-only. Approval, edit, expiry and revocation belong to the source
          case&apos;s memory review; the knowledge center cannot publish or edit it.{' '}
          <Link data-testid="memory-review-link" href="/cases">
            Open the case Memory review
          </Link>
          .
        </Feedback>
      ) : null}
      <p className="nexus-hint">
        Parsed chunks and exact source offsets are returned by scoped search after publication. The
        repository file remains the reviewed source; this screen only registers, publishes or revokes
        that fixed source. Historical versions remain traceable through persisted evidence.
      </p>
    </section>
  );
}
