'use client';

import { useEffect, useState } from 'react';
import type { DocumentVersion, Evidence } from '@nexus/contracts';
import { EvidenceSchema } from '@nexus/contracts';
import { Feedback, SourceLocator, StatusBadge } from '@nexus/ui';
import { readProblem } from '../../lib/browser';
import { tourAnchorProps } from '../tour/tour-anchor-attributes';
import { formatUtcTimestamp } from './format';

const MAX_SOURCE_CHARS = 4000;
const MAX_SOURCE_BYTES = 256 * 1024;
const MAX_SOURCE_STORED_CHARS = 200_000;
const TEXT_MEDIA = new Set(['text/plain', 'message/rfc822']);

export interface EvidencePanelProps {
  readonly evidence: readonly Evidence[];
  readonly documents: readonly DocumentVersion[];
  readonly selectedId: string | null;
  readonly onSelect: (id: string) => void;
}

function preview(facts: Record<string, unknown>): string {
  const text = JSON.stringify(facts, null, 2);
  return text.length > 4000 ? `${text.slice(0, 4000)}\n… bounded` : text;
}

function fieldValue(facts: Record<string, unknown>, key: string): string | null {
  const value = facts[key];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : null;
}

interface SourceWindow {
  readonly text: string;
  readonly start: number | null;
  readonly end: number | null;
  readonly truncated: boolean;
}

function sourceWindow(text: string, start: number | null, end: number | null): SourceWindow {
  const hasRange =
    start !== null && end !== null && start >= 0 && end > start && end <= text.length;
  if (text.length <= MAX_SOURCE_CHARS) {
    return {
      text,
      start: hasRange ? start : null,
      end: hasRange ? end : null,
      truncated: false,
    };
  }
  const anchor = hasRange ? start : 0;
  const from = Math.max(0, Math.min(anchor - 800, text.length - MAX_SOURCE_CHARS));
  const slice = text.slice(from, from + MAX_SOURCE_CHARS);
  const localStart = hasRange ? start - from : null;
  const localEnd = hasRange ? end - from : null;
  return {
    text: slice,
    start:
      localStart !== null && localStart >= 0 && localStart < slice.length ? localStart : null,
    end: localEnd !== null && localEnd > 0 && localEnd <= slice.length ? localEnd : null,
    truncated: from > 0 || from + slice.length < text.length,
  };
}

export function EvidencePanel({
  evidence,
  documents,
  selectedId,
  onSelect,
}: EvidencePanelProps) {
  const [selected, setSelected] = useState<Evidence | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [sourceText, setSourceText] = useState<string | null>(null);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [sourceLoading, setSourceLoading] = useState(false);

  useEffect(() => {
    if (selectedId === null) {
      setSelected(null);
      setError(null);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const response = await fetch(`/api/v1/evidence/${selectedId}`, {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        });
        if (!response.ok) {
          const problem = await readProblem(response);
          setError(problem.message ?? 'Evidence could not be loaded.');
          setSelected(null);
          return;
        }
        const parsed = EvidenceSchema.safeParse(await response.json());
        if (!parsed.success) {
          setError('Evidence response was not valid.');
          setSelected(null);
          return;
        }
        setSelected(parsed.data);
      } catch (caught) {
        if (!controller.signal.aborted) {
          setError(
            caught instanceof Error && caught.name === 'AbortError'
              ? 'Evidence request was cancelled.'
              : 'Evidence could not reach the server.',
          );
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    })();
    return () => controller.abort();
  }, [selectedId]);

  const sourceVersionId = selected?.locator?.documentVersionId ?? null;
  const sourceDocument =
    sourceVersionId === null
      ? null
      : (documents.find((document) => document.id === sourceVersionId) ?? null);
  const textSource =
    sourceDocument !== null && TEXT_MEDIA.has(sourceDocument.mediaType);

  useEffect(() => {
    setSourceText(null);
    setSourceError(null);
    if (sourceDocument === null || !textSource) {
      setSourceLoading(false);
      return;
    }
    const controller = new AbortController();
    setSourceLoading(true);
    void (async () => {
      try {
        if (sourceDocument.sizeBytes > MAX_SOURCE_BYTES) {
          setSourceError(
            'The authenticated source is too large for an inline preview; download the original instead.',
          );
          return;
        }
        const response = await fetch(
          `/api/v1/documents/${sourceDocument.documentId}/content`,
          {
            cache: 'no-store',
            credentials: 'same-origin',
            signal: controller.signal,
          },
        );
        if (!response.ok) {
          const problem = await readProblem(response);
          setSourceError(problem.message ?? 'The source text could not be loaded.');
          return;
        }
        const text = await response.text();
        setSourceText(text.slice(0, MAX_SOURCE_STORED_CHARS));
      } catch (caught) {
        if (!controller.signal.aborted) {
          setSourceError(
            caught instanceof Error && caught.name === 'AbortError'
              ? 'Source request was cancelled.'
              : 'The source text could not reach the server.',
          );
        }
      } finally {
        if (!controller.signal.aborted) {
          setSourceLoading(false);
        }
      }
    })();
    return () => controller.abort();
  }, [sourceDocument, textSource]);

  const facts =
    selected !== null &&
    selected.capturedFacts !== null &&
    typeof selected.capturedFacts === 'object' &&
    !Array.isArray(selected.capturedFacts)
      ? (selected.capturedFacts as Record<string, unknown>)
      : {};
  const sourceView =
    sourceText === null
      ? null
      : sourceWindow(
          sourceText,
          selected?.locator?.startOffset ?? null,
          selected?.locator?.endOffset ?? null,
        );

  return (
    <div className="nexus-evidence-layout" data-testid="evidence-panel" {...tourAnchorProps('case.evidence.locator')}>
      <section className="nexus-panel" aria-labelledby="evidence-list-heading">
        <div className="nexus-panel__header">
          <h2 id="evidence-list-heading">Evidence</h2>
          <StatusBadge tone="info">{evidence.length}</StatusBadge>
        </div>
        {evidence.length === 0 ? (
          <Feedback variant="empty" title="No linked evidence" testId="evidence-empty">
            No proposal evidence is visible for this case.
          </Feedback>
        ) : (
          <ul className="nexus-evidence-list">
            {evidence.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  className="nexus-evidence-list__button"
                  aria-pressed={entry.id === selectedId}
                  data-testid="evidence-item"
                  onClick={() => onSelect(entry.id)}
                >
                  <span>{entry.kind}</span>
                  <code>{entry.id.slice(0, 12)}…</code>
                  <StatusBadge tone={entry.sourceStatus === 'available' ? 'success' : 'danger'}>
                    {entry.sourceStatus}
                  </StatusBadge>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="nexus-panel" aria-labelledby="evidence-detail-heading">
        <div className="nexus-panel__header">
          <h2 id="evidence-detail-heading">Source</h2>
          {selected ? <StatusBadge tone="info">{selected.kind}</StatusBadge> : null}
        </div>
        {loading ? (
          <Feedback variant="loading" title="Loading evidence" testId="evidence-loading" />
        ) : error ? (
          <Feedback variant="error" title="Evidence unavailable" testId="evidence-error">
            {error}
          </Feedback>
        ) : selected === null ? (
          <Feedback variant="empty" title="Select evidence" testId="evidence-unselected">
            Choose an evidence record to inspect its source reference and captured facts.
          </Feedback>
        ) : (
          <div className="nexus-stack">
            <dl className="nexus-detail-list">
              <div>
                <dt>Evidence ID</dt>
                <dd>
                  <code>{selected.id}</code>
                </dd>
              </div>
              <div>
                <dt>Source reference</dt>
                <dd>
                  {selected.sourceRef
                    ? `${selected.sourceRef.system}:${selected.sourceRef.type}:${selected.sourceRef.id}@${selected.sourceRef.version}`
                    : 'no enterprise/document reference'}
                </dd>
              </div>
              <div>
                <dt>Captured</dt>
                <dd>{formatUtcTimestamp(selected.capturedAt)}</dd>
              </div>
              <div>
                <dt>Content hash</dt>
                <dd>
                  <code>{selected.contentHash}</code>
                </dd>
              </div>
              <div>
                <dt>Missing reason</dt>
                <dd>{selected.missingReason ?? '—'}</dd>
              </div>
            </dl>
            <SourceLocator locator={selected.locator} />
            {selected.locator?.documentVersionId ? (
              <div className="nexus-source-snippet" data-testid="source-preview">
                <div className="nexus-panel__header">
                  <h3>Authenticated source</h3>
                  {sourceDocument ? (
                    <StatusBadge tone="info">{sourceDocument.mediaType}</StatusBadge>
                  ) : null}
                </div>
                {sourceDocument === null ? (
                  <p className="nexus-hint" data-testid="source-unlinked">
                    The locator names document version{' '}
                    <code>{selected.locator.documentVersionId}</code>, but that version is not in
                    the visible case document list. No source text is shown.
                  </p>
                ) : (
                  <>
                    {textSource &&
                    sourceError === null &&
                    (sourceLoading || sourceText === null) ? (
                      <Feedback
                        variant="loading"
                        title="Loading source text"
                        testId="source-loading"
                      />
                    ) : sourceError !== null ? (
                      <Feedback variant="error" title="Source unavailable" testId="source-error">
                        {sourceError}
                      </Feedback>
                    ) : textSource && sourceView !== null ? (
                      <>
                        <pre className="nexus-code-block" data-testid="source-text">
                          {sourceView.start !== null && sourceView.end !== null ? (
                            <>
                              <span>{sourceView.text.slice(0, sourceView.start)}</span>
                              <mark data-testid="source-highlight">
                                {sourceView.text.slice(sourceView.start, sourceView.end)}
                              </mark>
                              <span>{sourceView.text.slice(sourceView.end)}</span>
                            </>
                          ) : (
                            sourceView.text
                          )}
                        </pre>
                        <p className="nexus-hint">
                          Authenticated original “{sourceDocument.originalFilename}”, document
                          version <code>{sourceDocument.id}</code>.
                          {sourceView.truncated
                            ? ` Preview is bounded to ${MAX_SOURCE_CHARS} characters around the recorded range.`
                            : ''}
                          {sourceView.start === null || sourceView.end === null
                            ? ' No valid character range was recorded, so no highlight is shown.'
                            : ''}
                        </p>
                      </>
                    ) : (
                      <p className="nexus-hint">
                        This source is a {sourceDocument.mediaType} file. Inline page rendering
                        arrives with the document center; the workbench does not fabricate a
                        highlight without stored source geometry.
                      </p>
                    )}
                    <a
                      className="nexus-button nexus-button--quiet"
                      data-testid="source-download"
                      href={`/api/v1/documents/${sourceDocument.documentId}/content`}
                    >
                      Download authenticated original
                    </a>
                  </>
                )}
              </div>
            ) : null}
            {selected.kind === 'calculation' ? (
              <dl className="nexus-detail-list">
                <div>
                  <dt>Rule version</dt>
                  <dd>{fieldValue(facts, 'ruleVersion') ?? 'not recorded'}</dd>
                </div>
                <div>
                  <dt>Input hash</dt>
                  <dd>
                    <code>{fieldValue(facts, 'inputHash') ?? 'not recorded'}</code>
                  </dd>
                </div>
                <div>
                  <dt>Result hash</dt>
                  <dd>
                    <code data-testid="calculation-result-hash">
                      {fieldValue(facts, 'resultHash') ?? 'not recorded'}
                    </code>
                  </dd>
                </div>
              </dl>
            ) : null}
            {selected.kind === 'document_page' ? (
              <div className="nexus-source-snippet">
                <p className="nexus-fact__label">Recorded field</p>
                <p>
                  {fieldValue(facts, 'field') ?? 'field'} = {fieldValue(facts, 'value') ?? 'null'}{' '}
                  ({fieldValue(facts, 'status') ?? 'unknown'})
                </p>
                <p className="nexus-hint">
                  The source locator records the exact page and code-point range. A text source is
                  shown above with the recorded range marked; a binary page preview belongs to the
                  document center.
                </p>
              </div>
            ) : null}
            <details open>
              <summary>Captured facts</summary>
              <pre className="nexus-code-block" data-testid="evidence-facts">
                {preview(facts)}
              </pre>
            </details>
          </div>
        )}
      </section>
    </div>
  );
}
