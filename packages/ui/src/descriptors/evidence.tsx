import type { UiDescriptor } from '@nexus/contracts';
import { descriptorActionHref, type DescriptorActionContext } from './actions';

type EvidenceListDescriptor = Extract<UiDescriptor, { kind: 'evidence_list' }>;

export interface EvidenceCardProps {
  readonly descriptor: EvidenceListDescriptor;
  readonly context: DescriptorActionContext;
}

/**
 * Read-only evidence list. A server-provided `open_evidence` action becomes a
 * fixed same-origin case route; any other action or a missing case context
 * renders as plain text.
 */
export function EvidenceCard({ descriptor, context }: EvidenceCardProps) {
  return (
    <section
      className="nexus-panel nexus-panel--nested"
      aria-labelledby="descriptor-evidence-heading"
      data-testid="descriptor-evidence"
    >
      <div className="nexus-panel__header">
        <h3 id="descriptor-evidence-heading">{descriptor.title}</h3>
        <span className="nexus-hint">Persisted sources</span>
      </div>
      <ul className="nexus-list">
        {descriptor.items.map((item) => {
          const href =
            item.action === null ? null : descriptorActionHref(item.action, context);
          return (
            <li key={item.evidenceId}>
              {href === null ? (
                <span>{item.label}</span>
              ) : (
                <a href={href}>
                  {item.label}
                </a>
              )}{' '}
              <code className="nexus-hint">{item.evidenceId.slice(0, 8)}…</code>
            </li>
          );
        })}
      </ul>
      <p className="nexus-hint">
        Labels come from persisted evidence metadata; the assistant cannot invent a source.
      </p>
    </section>
  );
}
