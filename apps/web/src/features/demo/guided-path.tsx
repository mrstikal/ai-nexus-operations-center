import Link from 'next/link';
import type { DemoGuidedPath } from '@nexus/contracts';
import { StatusBadge } from '@nexus/ui';

/**
 * Guided demo content points at the real screens. There are no detached
 * slides, generated UI or named browser/kill tools in the steps.
 */
export function GuidedPathsPanel({
  paths,
}: {
  readonly paths: readonly DemoGuidedPath[];
}) {
  return (
    <section className="nexus-stack" aria-labelledby="demo-guided-heading" data-testid="demo-guided">
      <div className="nexus-panel__header">
        <div>
          <p className="nexus-eyebrow">Guided paths</p>
          <h2 id="demo-guided-heading">Overview and complete walks</h2>
        </div>
        <StatusBadge tone="info">Real screens</StatusBadge>
      </div>
      <p className="nexus-hint">
        Each step opens an actual application screen. A guided fault variant is deliberately not a
        button here: it uses the owned integration harness and manual technical steps, never a
        browser shell or process-kill control.
      </p>
      <div className="nexus-card-grid">
        {paths.map((guided) => (
          <article
            className="nexus-card"
            key={guided.id}
            data-testid={`demo-guided-${guided.id}`}
            aria-labelledby={`demo-guided-${guided.id}-title`}
          >
            <div className="nexus-card__header">
              <h3 id={`demo-guided-${guided.id}-title`}>{guided.title}</h3>
              <StatusBadge tone="neutral">{guided.durationLabel}</StatusBadge>
            </div>
            <ol>
              {guided.steps.map((step) => (
                <li key={`${guided.id}-${step.href}-${step.label}`}>
                  <Link href={step.href}>{step.label}</Link>
                  <p className="nexus-hint">{step.description}</p>
                </li>
              ))}
            </ol>
          </article>
        ))}
      </div>
    </section>
  );
}
