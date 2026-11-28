import type { EvidenceLocator } from '@nexus/contracts';

export interface SourceLocatorProps {
  readonly locator: EvidenceLocator | null;
  readonly label?: string;
}

function range(locator: EvidenceLocator): string {
  if (locator.startOffset === null || locator.endOffset === null) {
    return 'offset not recorded';
  }
  return `characters ${locator.startOffset}–${locator.endOffset}`;
}

export function SourceLocator({ locator, label = 'Source' }: SourceLocatorProps) {
  if (locator === null) {
    return (
      <p className="nexus-source-locator nexus-source-locator--missing" data-testid="source-locator">
        {label}: no document locator was recorded for this evidence.
      </p>
    );
  }
  return (
    <p className="nexus-source-locator" data-testid="source-locator">
      {label}: document version <code>{locator.documentVersionId ?? 'unrecorded'}</code>
      {locator.page === null ? '' : `, page ${locator.page}`}; {range(locator)}
      {locator.bbox
        ? `; box ${locator.bbox.x},${locator.bbox.y} ${locator.bbox.width}×${locator.bbox.height}`
        : '; no bounding box recorded'}
    </p>
  );
}
