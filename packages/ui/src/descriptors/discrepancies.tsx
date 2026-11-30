import type { UiDescriptor } from '@nexus/contracts';

type DiscrepancyListDescriptor = Extract<UiDescriptor, { kind: 'discrepancy_list' }>;

export interface DiscrepanciesCardProps {
  readonly descriptor: DiscrepancyListDescriptor;
}

/**
 * Read-only deterministic discrepancy list. Messages are plain text and are
 * escaped by React; no HTML, link or executable content is accepted by the
 * descriptor schema.
 */
export function DiscrepanciesCard({ descriptor }: DiscrepanciesCardProps) {
  return (
    <section
      className="nexus-panel nexus-panel--nested"
      aria-labelledby="descriptor-discrepancies-heading"
      data-testid="descriptor-discrepancies"
    >
      <div className="nexus-panel__header">
        <h3 id="descriptor-discrepancies-heading">{descriptor.title}</h3>
        <span className="nexus-hint">Deterministic report</span>
      </div>
      {descriptor.items.length === 0 ? (
        <p className="nexus-hint">No discrepancy is recorded in the persisted report.</p>
      ) : (
        <ul className="nexus-list" data-testid="descriptor-discrepancy-items">
          {descriptor.items.map((item, index) => (
            <li key={`${item.code}-${String(index)}`}>
              <strong>{item.code}</strong> — {item.label}
              {item.detail ? <span className="nexus-hint"> {item.detail}</span> : null}
            </li>
          ))}
        </ul>
      )}
      <p className="nexus-hint">
        The finance approval and reconciliation controls remain on the case and approval screens.
      </p>
    </section>
  );
}
