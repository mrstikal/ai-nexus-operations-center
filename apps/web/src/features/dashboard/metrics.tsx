import type { DashboardSnapshot } from '@nexus/contracts';

export interface DashboardMetricsProps {
  readonly snapshot: DashboardSnapshot;
}

function value(unit: 'count' | 'microusd', raw: string): string {
  if (unit === 'microusd') {
    return `${raw} µUSD`;
  }
  return raw;
}

export function DashboardMetrics({ snapshot }: DashboardMetricsProps) {
  return (
    <section className="nexus-panel" aria-labelledby="dashboard-metrics-heading" data-testid="dashboard-metrics">
      <div className="nexus-panel__header">
        <h2 id="dashboard-metrics-heading">Operational metrics</h2>
        <span className="nexus-hint">Server snapshot · as of {snapshot.asOf}</span>
      </div>
      <div className="nexus-card-grid">
        {snapshot.metrics.map((metric) => (
          <article
            className="nexus-card"
            id={`metric-${metric.key}`}
            key={metric.key}
            data-testid="dashboard-metric"
          >
            <div className="nexus-card__header">
              <h3>{metric.label}</h3>
            </div>
            <p className="nexus-dashboard-metric" data-testid={`metric-value-${metric.key}`}>
              {value(metric.unit, metric.value)}
            </p>
            <p className="nexus-hint">
              <code>{metric.key}</code>
              {metric.sourceIds.length === 0 ? null : (
                <> · {metric.sourceIds.length} source record(s)</>
              )}
            </p>
          </article>
        ))}
      </div>
      <p className="nexus-hint">
        Every value is computed by SQL over the active sandbox. The dashboard does not show predicted
        savings or an invented metric.
      </p>
    </section>
  );
}
