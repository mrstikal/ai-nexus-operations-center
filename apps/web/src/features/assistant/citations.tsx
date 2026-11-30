'use client';

import type { AssistantCitation } from '@nexus/contracts';

export interface AssistantAnswerProps {
  readonly text: string;
  readonly testId: string;
}

/**
 * Assistant text is rendered as a single escaped text node. It is deliberately
 * not parsed as markdown, so a model cannot create a link, image, HTML element
 * or executable target. Evidence navigation exists only through the validated
 * citation list below.
 */
export function AssistantAnswer({ text, testId }: AssistantAnswerProps) {
  return (
    <p className="nexus-assistant__text" data-testid={testId}>
      {text}
    </p>
  );
}

export interface CitationListProps {
  readonly caseId: string | null;
  readonly citations: readonly AssistantCitation[];
  readonly testId?: string;
}

export function CitationList({
  caseId,
  citations,
  testId = 'assistant-citations',
}: CitationListProps) {
  if (citations.length === 0) {
    return null;
  }
  return (
    <div className="nexus-assistant__citations" data-testid={testId}>
      <p className="nexus-rail-label">Sources</p>
      <ul className="nexus-list">
        {citations.map((citation) => (
          <li key={citation.evidenceId}>
            {caseId === null ? (
              <span>{citation.label}</span>
            ) : (
              <a
                data-testid="assistant-citation"
                href={`/cases/${caseId}?evidence=${citation.evidenceId}`}
              >
                {citation.label}
              </a>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
