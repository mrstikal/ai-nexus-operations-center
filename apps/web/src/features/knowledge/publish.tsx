'use client';

import { useState } from 'react';
import type {
  KnowledgeDocument,
  KnowledgePublicationResponse,
  KnowledgeVersion,
} from '@nexus/contracts';
import { Feedback, TextAreaField } from '@nexus/ui';
import {
  KnowledgeRequestError,
  publishKnowledge,
  revokeKnowledge,
} from './api';

export interface KnowledgePublishProps {
  readonly document: KnowledgeDocument;
  readonly draftVersion: KnowledgeVersion | null;
  readonly publishedVersion: KnowledgeVersion | null;
  readonly canAdmin: boolean;
  readonly onPublished: (result: KnowledgePublicationResponse) => void;
  readonly onRevoked: (result: KnowledgePublicationResponse) => void;
}

export function KnowledgePublish({
  document,
  draftVersion,
  publishedVersion,
  canAdmin,
  onPublished,
  onRevoked,
}: KnowledgePublishProps) {
  const [pending, setPending] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const draft = draftVersion;
  const published = publishedVersion;

  if (!canAdmin) {
    return (
      <Feedback variant="read-only" title="Publication requires the admin role" testId="knowledge-publish-readonly">
        You can inspect the catalog, version metadata and sources. Only an admin can ingest, publish
        or revoke knowledge, and the server enforces that role on every mutation.
      </Feedback>
    );
  }
  if (document.kind === 'memory') {
    return (
      <Feedback variant="read-only" title="Read-only memory projection" testId="knowledge-memory-actions">
        A memory projection follows the approved operational-memory lifecycle. It is never
        independently publishable or revocable from the knowledge center.
      </Feedback>
    );
  }
  if (draft === null && published === null) {
    return (
      <Feedback variant="empty" title="No editable version" testId="knowledge-publish-empty">
        Register a reviewed source before publishing.
      </Feedback>
    );
  }

  async function publish(): Promise<void> {
    if (pending) {
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = await publishKnowledge(document.id);
      onPublished(result);
    } catch (caught) {
      setError(
        caught instanceof KnowledgeRequestError
          ? `${caught.code ?? 'REJECTED'}: ${caught.message}`
          : 'The draft was not published.',
      );
    } finally {
      setPending(false);
    }
  }

  async function revoke(): Promise<void> {
    if (pending) {
      return;
    }
    if (reason.trim() === '') {
      setError('A bounded reason is required for revocation.');
      return;
    }
    setPending(true);
    setError(null);
    try {
      const result = await revokeKnowledge(document.id, {
        reason: reason.trim(),
      });
      setReason('');
      onRevoked(result);
    } catch (caught) {
      setError(
        caught instanceof KnowledgeRequestError
          ? `${caught.code ?? 'REJECTED'}: ${caught.message}`
          : 'The published version was not revoked.',
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="nexus-panel" aria-labelledby="knowledge-publish-heading" data-testid="knowledge-publish">
      <div className="nexus-panel__header">
        <h2 id="knowledge-publish-heading">Publication control</h2>
        <span className="nexus-hint">Audited admin mutation</span>
      </div>
      {draft !== null ? (
        <div className="nexus-stack" data-testid="knowledge-publish-draft">
          <p className="nexus-hint">
            Publishing draft v{draft.versionNo} validates the exact source and (for policy) the
            canonical bundle hash. A policy publication also expires open unexecuted proposals; an
            informational publication does not.
          </p>
          <div className="nexus-form-actions">
            <button
              className="nexus-button nexus-button--primary"
              data-testid="knowledge-publish-submit"
              disabled={pending}
              onClick={() => {
                void publish();
              }}
              type="button"
            >
              {pending ? 'Publishing…' : `Publish draft v${draft.versionNo}`}
            </button>
          </div>
        </div>
      ) : null}
      {published !== null ? (
        <div className="nexus-stack" data-testid="knowledge-revoke">
          <p className="nexus-hint">
            Revoking published v{published.versionNo} withdraws the current version and excludes it
            from new retrieval while keeping its historical text and evidence.
            {draft === null
              ? ''
              : ' The pending draft is not published by this action.'}
          </p>
          <TextAreaField
            id="knowledge-revoke-reason"
            label="Revocation reason"
            maxLength={500}
            onChange={setReason}
            required
            rows={2}
            testId="knowledge-revoke-reason"
            value={reason}
          />
          <div className="nexus-form-actions">
            <button
              className="nexus-button nexus-button--danger"
              data-testid="knowledge-revoke-submit"
              disabled={pending}
              onClick={() => {
                void revoke();
              }}
              type="button"
            >
              {pending ? 'Revoking…' : `Revoke published v${published.versionNo}`}
            </button>
          </div>
        </div>
      ) : null}
      {draft === null && published === null ? (
        <p className="nexus-hint" data-testid="knowledge-no-current-control">
          This document has no draft or published version to control.
        </p>
      ) : null}
      {error !== null ? (
        <Feedback variant="error" title="Knowledge mutation rejected" testId="knowledge-action-error">
          {error}
        </Feedback>
      ) : null}
    </section>
  );
}
