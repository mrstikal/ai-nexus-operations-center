'use client';

import type { FieldSource } from '@nexus/contracts';
import { Feedback } from '@nexus/ui';

export interface SourceViewerProps {
  readonly pages: ReadonlyArray<{ readonly page: number; readonly text: string }>;
  readonly selected: FieldSource | null;
}

function highlighted(text: string, source: FieldSource | null, page: number) {
  if (source === null || source.page !== page) {
    return text;
  }
  const characters = Array.from(text);
  const start = Math.max(0, Math.min(source.start, characters.length));
  const end = Math.max(start, Math.min(source.end, characters.length));
  return (
    <>
      {characters.slice(0, start).join('')}
      <mark data-testid="source-highlight">{characters.slice(start, end).join('')}</mark>
      {characters.slice(end).join('')}
    </>
  );
}

export function SourceViewer({ pages, selected }: SourceViewerProps) {
  if (pages.length === 0) {
    return (
      <Feedback variant="empty" title="No stored page text" testId="source-pages-empty">
        The document has no extracted page text yet. Scanned pages may need OCR review before a
        source can be inspected.
      </Feedback>
    );
  }
  return (
    <section className="nexus-panel nexus-panel--nested" aria-labelledby="source-heading" data-testid="source-viewer">
      <div className="nexus-panel__header">
        <h3 id="source-heading">Stored page text</h3>
        <span className="nexus-hint">
          Rendered as inert text; document markup is never interpreted.
        </span>
      </div>
      {selected !== null ? (
        <p className="nexus-hint" data-testid="source-location">
          Selected source: page {selected.page}, characters {selected.start}–{selected.end}.
        </p>
      ) : (
        <p className="nexus-hint">Select a field to highlight its exact page span.</p>
      )}
      <div className="nexus-stack">
        {pages.map((page) => (
          <article key={page.page} data-testid={`source-page-${page.page}`}>
            <h4>Page {page.page}</h4>
            <pre className="nexus-page-text" aria-label={`Page ${page.page} text`}>
              {highlighted(page.text, selected, page.page)}
            </pre>
          </article>
        ))}
      </div>
    </section>
  );
}
